// The side pane's view of Word, Excel and PowerPoint files: the main process extracts their text with the same code
// read_file uses, after the usual workspace checks; the window renders it as Markdown. Documents are built in memory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Workspace } from "../../src/client/tools";
import { MAX_DOCUMENT_FILE_BYTES, extractDocument } from "../../src/client/documents";
import { makeDocx, makePdf, makePptx, makeXlsx, makeZip, slideShape, wordParagraph, wordTable } from "../../test/fixtures/documents";
import { MAX_DOCUMENT_PREVIEW_CHARS, previewDocument, previewDocumentKind } from "../src/main/document-preview";
import { previewType } from "../src/main/file-preview";
import { WorkspaceFiles } from "../src/main/workspace-files";
import { documentNote, formatForPath, hasSource, viaExtraction, viaProtocol } from "../src/renderer/src/FilePreviews";
import { Message } from "../src/renderer/src/Message";

Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });

async function workspace(t: { after(fn: () => unknown): void }) {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "hc-document-preview-")));
  const root = path.join(base, "project");
  await mkdir(root);
  const ws = new Workspace(root);
  t.after(async () => { await ws.close(); await rm(base, { recursive: true, force: true }); });
  return { base, root, files: new WorkspaceFiles(ws) };
}

test("Word, Excel and PowerPoint files open as extracted text; the pane renders it as headings and tables only", async (t) => {
  const { root, files } = await workspace(t);
  await writeFile(path.join(root, "Report.docx"), makeDocx([
    wordParagraph("Quarterly report", { style: "Heading1" }),
    wordParagraph("![pixel](https://example.invalid/t.png) [click](https://example.invalid/x) <img src=x onerror=alert(1)> *plain* & simple"),
    wordParagraph("see www.example.invalid or mail someone@example.invalid"),
    wordTable([["Item", "Count"], ["a|b", "2"]]),
  ].join("")));
  const word = await previewDocument(files, "Report.docx");
  assert.deepEqual({ kind: word.kind, path: word.path, truncated: word.truncated, count: word.count }, { kind: "docx", path: "Report.docx", truncated: false, count: undefined });
  assert.ok(word.size > 500);
  const html = renderToStaticMarkup(createElement(Message, { text: word.content, tools: false, plain: true }));
  assert.match(html, /<h1>Quarterly report<\/h1>/);
  assert.match(html, /<table>.*<th>Item<\/th><th>Count<\/th>.*<td>a\|b<\/td><td>2<\/td>.*<\/table>/s);
  // Text from the document stays text: no image is loaded, no link is made from its markup, no HTML is inserted.
  assert.doesNotMatch(html, /<img|<a |<em>|onerror=alert\(1\)>/);
  assert.match(html, /<p>!\[pixel\]\(https:\/\/example\.invalid\/t\.png\) \[click\]\(https:\/\/example\.invalid\/x\) &lt;img src=x onerror=alert\(1\)&gt; \*plain\* &amp; simple<\/p>/);
  assert.match(html, /<p>see www\.example\.invalid or mail someone@example\.invalid<\/p>/);
  // The pane asks for the plain rendering; an ordinary reply would turn the written addresses into links.
  assert.match(renderToStaticMarkup(createElement(Message, { text: word.content, tools: false })), /<a href="http:\/\/www\.example\.invalid"/);
  assert.match(readFileSync(new URL("../src/renderer/src/SidePane.tsx", import.meta.url), "utf8"), /<Message text=\{extracted\.content\} tools=\{false\} plain \/>/);

  await mkdir(path.join(root, "data"));
  await writeFile(path.join(root, "data/book.XLSX"), makeXlsx([
    { name: "销售", rows: `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>12.5</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>&lt;b&gt;bold?&lt;/b&gt;</t></is></c></row>` },
    { name: "Hidden", rows: "", state: "hidden" },
  ], { strings: ["名称"] }));
  const sheet = await previewDocument(files, "data/book.XLSX");
  assert.equal(sheet.kind, "xlsx");
  assert.equal(sheet.count, 2);
  assert.equal(sheet.path, "data/book.XLSX");
  const sheetHtml = renderToStaticMarkup(createElement(Message, { text: sheet.content, tools: false, plain: true }));
  assert.match(sheetHtml, /<h2>工作表 1：销售<\/h2>/);
  assert.match(sheetHtml, /<th><\/th><th>A<\/th><th>B<\/th>/);
  assert.match(sheetHtml, /<td>1<\/td><td>名称<\/td><td>12\.5<\/td>/);
  assert.match(sheetHtml, /<td>&lt;b&gt;bold\?&lt;\/b&gt;<\/td>/);
  assert.match(sheetHtml, /<h2>工作表 2：Hidden（隐藏）<\/h2>.*（空表）/s);

  await writeFile(path.join(root, "deck.pptx"), makePptx([{ shapes: slideShape(["Welcome"], { placeholder: "title" }) + slideShape(["first", "  second"], { placeholder: "body" }), notes: ["remember this"] }, { shapes: "" }]));
  const deck = await previewDocument(files, path.join(root, "deck.pptx"));
  assert.equal(deck.count, 2);
  const deckHtml = renderToStaticMarkup(createElement(Message, { text: deck.content, tools: false, plain: true }));
  assert.match(deckHtml, /<h2>第 1 页<\/h2>\s*<h3>Welcome<\/h3>\s*<ul>\s*<li>first\s*<ul>\s*<li>second<\/li>/);
  assert.match(deckHtml, /<h3>备注<\/h3>\s*<p>remember this<\/p>/);
  assert.match(deckHtml, /<h2>第 2 页<\/h2>\s*<p>（这一页没有文字）<\/p>/);
});

test("the document preview keeps the workspace boundary, the size limits and says why a file is not shown", async (t) => {
  const { base, root, files } = await workspace(t);
  const document = makeDocx(wordParagraph("inside the workspace"));
  await writeFile(path.join(root, "ok.docx"), document);
  await writeFile(path.join(base, "outside.docx"), makeDocx(wordParagraph("outside the workspace")));
  await symlink(path.join(base, "outside.docx"), path.join(root, "link.docx"));
  await symlink(path.join(root, "ok.docx"), path.join(root, "alias.docx"));
  // Only what read_file may read: paths outside, and links leading outside, are refused before anything is opened.
  for (const outside of [path.join(base, "outside.docx"), "../outside.docx", "link.docx"]) await assert.rejects(previewDocument(files, outside), /outside the workspace/, outside);
  assert.match((await previewDocument(files, "alias.docx")).content, /^inside the workspace$/);
  await assert.rejects(previewDocument(files, "missing.docx"), /ENOENT/);
  await mkdir(path.join(root, "folder.docx"));
  await assert.rejects(previewDocument(files, "folder.docx"), /只能查看普通文件|EISDIR/);
  await assert.rejects(previewDocument(files, "a\0b.docx"), /文件路径无效/);

  // Only the three Office formats come this way: a PDF has Chromium's viewer, other files their own previews.
  await writeFile(path.join(root, "paper.pdf"), makePdf([["text"]]));
  await writeFile(path.join(root, "notes.md"), "# notes");
  for (const other of ["paper.pdf", "notes.md", "ok.docx.bak"]) await assert.rejects(previewDocument(files, other), /这种文件不能预览/, other);
  assert.equal(previewDocumentKind("a/B.PPTX"), "pptx");
  assert.equal(previewDocumentKind("paper.pdf"), undefined);
  assert.equal(previewType("ok.docx"), undefined, "never served through the preview protocol");
  assert.deepEqual(previewType("paper.pdf"), { kind: "pdf", mime: "application/pdf" });

  // The same 40 MiB limit as read_file, checked before the file is read (a sparse file here).
  await writeFile(path.join(root, "huge.pptx"), makePptx([{ shapes: "" }]));
  await truncate(path.join(root, "huge.pptx"), MAX_DOCUMENT_FILE_BYTES + 1);
  let extracted = 0;
  const counting: typeof extractDocument = (...args) => { extracted++; return extractDocument(...args); };
  await assert.rejects(previewDocument(files, "huge.pptx", counting), /文件太大（超过 40 MB），不预览/);
  // Files that only carry the name, protected files and hostile archives get a reason, in Chinese.
  await writeFile(path.join(root, "text.docx"), "plain text\n");
  await assert.rejects(previewDocument(files, "text.docx", counting), /文件内容不是 Office 文档，不能预览/);
  await writeFile(path.join(root, "locked.xlsx"), Buffer.concat([Buffer.from("d0cf11e0a1b11ae1", "hex"), Buffer.alloc(512)]));
  await assert.rejects(previewDocument(files, "locked.xlsx", counting), /这个文件有密码保护，或是旧版 Office 格式，不能预览/);
  assert.equal(extracted, 0, "none of these reached the parser");
  await writeFile(path.join(root, "bomb.docx"), makeZip([{ name: "word/document.xml", data: Buffer.alloc(32 * 1024 * 1024) }]));
  await assert.rejects(previewDocument(files, "bomb.docx"), /word\/document\.xml 解压后膨胀超过 200 倍（可能是压缩炸弹或文件已损坏），没有读取/);
  await writeFile(path.join(root, "broken.docx"), document.subarray(0, document.length - 30));
  await assert.rejects(previewDocument(files, "broken.docx"), /文件已损坏，或不是 Office 文档/);

  // A long document is cut at the preview's text limit, with a line that says so.
  await writeFile(path.join(root, "long.docx"), makeDocx(Array.from({ length: 9000 }, (_, i) => wordParagraph(`Paragraph ${i} ${"lorem ipsum dolor sit amet ".repeat(3)}`)).join("")));
  const long = await previewDocument(files, "long.docx");
  assert.equal(long.truncated, true);
  assert.ok(long.content.length <= MAX_DOCUMENT_PREVIEW_CHARS + 40, String(long.content.length));
  assert.match(long.content, /\n\n（内容较多，后面的没有显示）$/);
  assert.equal(MAX_DOCUMENT_PREVIEW_CHARS, 512 * 1024);
});

test("Office files get the extracted view in the files pane: read-only, without a source toggle", async () => {
  for (const name of ["a/b/Report.DOCX", "book.xlsx", "deck.pptx"]) {
    const format = formatForPath(name);
    assert.equal(format, "document", name);
    assert.ok(viaExtraction(format) && !hasSource(format) && !viaProtocol(format));
  }
  for (const name of ["old.doc", "old.xls", "old.ppt", "macro.xlsm", "docx"]) assert.equal(formatForPath(name), "text", name);
  assert.equal(formatForPath("paper.pdf"), "pdf");
  assert.ok(!viaExtraction("pdf") && !viaExtraction("csv") && !viaExtraction("markdown"));
  assert.equal(documentNote({ kind: "docx" }), "Word 文档：只显示文字和表格");
  assert.equal(documentNote({ kind: "xlsx", count: 3 }), "Excel 表格，共 3 个工作表：只显示单元格的内容");
  assert.equal(documentNote({ kind: "pptx", count: 12 }), "PowerPoint 幻灯片，共 12 页：只显示文字和备注");
  assert.equal(documentNote({ kind: "pptx" }), "PowerPoint 幻灯片：只显示文字和备注");

  const { SidePane } = await import("../src/renderer/src/SidePane");
  const view = { meta: { id: "session", title: "t", workspace: "/project", model: "m", createdAt: 1, updatedAt: 1 }, items: [], status: "ready" as const, live: true };
  const nothing = () => {};
  const pane = (filePath: string, fileLine?: number) => renderToStaticMarkup(createElement(SidePane, {
    tab: "files" as const, onTab: nothing, onClose: nothing, view, changes: [], files: ["report.docx", "data.csv"], filePath, fileLine, onFile: nothing, revision: "1", onError: nothing,
  }));
  const word = pane("report.docx");
  assert.match(word, /report\.docx/);
  assert.match(word, /正在读取…/);
  assert.match(word, /<span class="badge">只读<\/span>/);
  assert.doesNotMatch(word, /file-mode-source|file-mode-preview/);
  // A link with a line number does not turn the document into a source view either.
  assert.doesNotMatch(pane("report.docx", 12), /file-mode-source|code-scroll/);
  assert.match(pane("data.csv"), /file-mode-source/);
});
