// read_file on PDF, Word, Excel and PowerPoint files (src/client/documents.ts). Every document is built here, in
// memory: nothing binary is checked in, and no real model or network is involved.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { Workspace } from "../src/client/tools.js";
import { activeDocumentWorkers, documentKind, documentSignature, extractDocument } from "../src/client/documents.js";
import { createTextTools } from "../src/client/documents/text.js";
import { createXmlTools } from "../src/client/documents/xml.js";
import { createZipReader } from "../src/client/documents/zip.js";
import { DOCUMENT_LIMITS, MAX_DOCUMENT_FILE_BYTES, MAX_READ_FILE_BYTES, MAX_RESULT_CHARS } from "../src/limits.js";
import { PDF_GBK_FONT, makeDocx, makePdf, makePptx, makeXlsx, makeZip, slideShape, wordParagraph, wordTable } from "./fixtures/documents.js";

function setup(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "hc-documents-"));
  const ws = new Workspace(root);
  t.after(async () => { await ws.close(); rmSync(root, { recursive: true, force: true }); });
  const put = (name: string, data: Buffer | string) => { writeFileSync(path.join(root, name), data); return name; };
  const read = (name: string, input: object = {}) => ws.run("read_file", { path: name, ...input });
  return { root, ws, put, read };
}
/** The extracted text without read_file's header line and line numbers. */
const body = (text: string) => text.split("\n").filter((line) => !line.startsWith("[")).map((line) => line.replace(/^ *\d+\t/, "")).join("\n");
const refused = async (data: Buffer, kind: "docx" | "xlsx" | "pptx" | "pdf", pattern: RegExp, limits?: Partial<Record<keyof typeof DOCUMENT_LIMITS, number>>) => {
  await assert.rejects(extractDocument(data, kind, { limits }), (error: Error) => { assert.match(error.message, pattern); return true; });
};
/** How many worker threads were started since this call (each extraction starts one). */
function countWorkers() {
  let started = 0;
  const count = () => { started++; };
  process.on("worker", count);
  return () => started;
}
/** A worker thread ends a moment after its answer arrived. */
const idle = async () => {
  for (let i = 0; i < 250 && activeDocumentWorkers(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  return activeDocumentWorkers();
};

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

test("docx: headings, paragraphs, lists, tables and footnotes come out as Markdown, in order", async (t) => {
  const { put, read } = setup(t);
  const document = makeDocx([
    wordParagraph("Annual Report", { style: "Title" }),
    wordParagraph("Overview", { style: "Heading1" }),
    wordParagraph("Costs & <revenue> rose 5%."),
    wordParagraph("Details", { style: "Sub" }), // a style based on "heading 2"
    `<w:p><w:pPr><w:outlineLvl w:val="2"/></w:pPr><w:r><w:t>Direct level three</w:t></w:r></w:p>`,
    wordParagraph("first bullet", { list: [1, 0] }), wordParagraph("nested bullet", { list: [1, 1] }), wordParagraph("second bullet", { list: [1, 0] }),
    wordParagraph("step one", { list: [2, 0] }), wordParagraph("sub step", { list: [2, 1] }), wordParagraph("step two", { list: [2, 0] }),
    wordTable([["Name", "Qty"], ["Apple | pear", "3\nthree"], ["Kiwi", "5"]]),
    // A merged cell spans two columns; a nested table's text stays in its cell.
    `<w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Wide</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Last</w:t></w:r></w:p></w:tc></w:tr>`
      + `<w:tr><w:tc><w:p><w:r><w:t>a</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>b</w:t></w:r></w:p>${wordTable([["inner"]])}</w:tc><w:tc><w:p><w:r><w:t>c</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`,
    // Tracked changes: deleted text is gone, inserted text stays. Line breaks and tabs are kept; field codes are not text.
    `<w:p><w:r><w:t>Kept</w:t></w:r><w:del><w:r><w:delText> removed</w:delText></w:r></w:del><w:ins><w:r><w:t xml:space="preserve"> added</w:t></w:r></w:ins>`
      + `<w:r><w:br/><w:t>next line</w:t><w:tab/><w:t>tabbed</w:t></w:r><w:r><w:instrText> HYPERLINK "https://example.invalid" </w:instrText></w:r></w:p>`,
    // A text box is stored twice (drawing and fallback); it is read once.
    `<w:p><w:r><mc:AlternateContent xmlns:mc="m"><mc:Choice><w:drawing><w:txbxContent><w:p><w:r><w:t>In a box</w:t></w:r></w:p></w:txbxContent></w:drawing></mc:Choice>`
      + `<mc:Fallback><w:pict><w:txbxContent><w:p><w:r><w:t>In a box</w:t></w:r></w:p></w:txbxContent></w:pict></mc:Fallback></mc:AlternateContent></w:r><w:r><w:t>Anchor</w:t></w:r></w:p>`,
    wordParagraph("After", { raw: '<w:r><w:footnoteReference w:id="2"/></w:r>' }),
  ].join(""), {
    "word/footnotes.xml": `<w:footnotes ${W}><w:footnote w:type="separator" w:id="0"><w:p><w:r><w:t>separator</w:t></w:r></w:p></w:footnote><w:footnote w:id="2"><w:p><w:r><w:t>A note.</w:t></w:r></w:p></w:footnote></w:footnotes>`,
    "docProps/app.xml": "<Properties><Pages>3</Pages></Properties>",
  });
  const result = await read(put("Report.DOCX", document));
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text.split("\n")[0], /^\[Word document \(\.docx\), 3 pages when last saved, \d+ KiB\. Below is text extracted/);
  assert.equal(body(result.text), [
    "# Annual Report", "", "# Overview", "", "Costs & <revenue> rose 5%.", "", "## Details", "", "### Direct level three", "",
    "- first bullet", "    - nested bullet", "- second bullet", "1. step one", "    1. sub step", "2. step two", "",
    "| Name | Qty |", "| --- | --- |", "| Apple \\| pear | 3<br>three |", "| Kiwi | 5 |", "",
    "| Wide |  | Last |", "| --- | --- | --- |", "| a | b<br>inner | c |", "",
    "Kept added", "next line\ttabbed", "", "In a box", "", "Anchor", "", "After[^2]", "", "[^2]: A note.",
  ].join("\n"));
  assert.doesNotMatch(result.text, /removed|HYPERLINK|separator/);
});

test("xlsx: sheets as tables with shared and inline strings, numbers, dates, and a line for what is not shown", async (t) => {
  const { put, read } = setup(t);
  const styles = `<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd\\ hh:mm"/><numFmt numFmtId="165" formatCode="#,##0.00 &quot;days&quot;"/></numFmts>`
    + `<cellStyleXfs count="1"><xf numFmtId="14"/></cellStyleXfs><cellXfs count="6"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="9"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="20"/></cellXfs>`;
  const rows = `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><r><t>In</t></r><r><t>line</t></r><rPh><t>phonetic</t></rPh></is></c></row>`
    + `<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>0.30000000000000004</v></c><c r="C2" s="1"><v>45000</v></c><c r="D2" s="2"><v>0.25</v></c><c r="E2" t="b"><v>1</v></c><c r="F2" s="4"><v>1234.5</v></c></row>`
    + `<row r="3"/>`
    + `<row r="5"><c r="B5" s="3"><v>45000.5</v></c><c r="C5" t="str"><f>A1&amp;"x"</f><v>Name&amp;x</v></c><c r="D5" t="e"><v>#DIV/0!</v></c><c r="E5" s="5"><v>0.75</v></c><c r="F5" s="1"/></row>`;
  const workbook = makeXlsx([{ name: "Sales & more", rows }, { name: "Empty", rows: "", state: "hidden" }], { strings: ["Name", "Amount", "Widget | A", "never used"], styles });
  const result = await read(put("book.xlsx", workbook));
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /^\[Excel workbook \(\.xlsx\), 2 sheets, /);
  assert.equal(body(result.text), [
    "## 工作表 1：Sales & more", "",
    "|  | A | B | C | D | E | F |", "| --- | --- | --- | --- | --- | --- | --- |",
    "| 1 | Name | Amount | Inline |  |  |  |",
    "| 2 | Widget \\| A | 0.3 | 2023-03-15 | 25% | TRUE | 1234.5 |",
    "| 5 |  | 2023-03-15 12:00 | Name&x | #DIV/0! | 18:00 |  |", "",
    "## 工作表 2：Empty (hidden)", "", "(empty sheet)",
  ].join("\n"));

  // The 1904 date system, and bounded rows and columns with an explicit line for the rest.
  const wide = Array.from({ length: 7 }, (_, r) => `<row r="${r + 1}">${["A", "B", "C", "D"].map((c, i) => `<c r="${c}${r + 1}"${i === 0 ? ' s="1"' : ""}><v>${r * 10 + i}</v></c>`).join("")}</row>`).join("");
  const bounded = await extractDocument(makeXlsx([{ name: "Wide", rows: wide }], { styles: `<cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs>`, date1904: true }), "xlsx", { limits: { sheetRows: 3, sheetColumns: 2 } });
  assert.equal(bounded.text, ["## 工作表 1：Wide", "", "|  | A | B |", "| --- | --- | --- |", "| 1 | 1904-01-01 | 1 |", "| 2 | 1904-01-11 | 11 |", "| 3 | 1904-01-21 | 21 |", "",
    "(4 more rows not shown)", "", "(2 more columns not shown)"].join("\n"));
  assert.equal(bounded.count, 1);

  // The real limit: 2000 rows of a sheet are shown, the others counted.
  const many = Array.from({ length: DOCUMENT_LIMITS.sheetRows + 7 }, (_, r) => `<row r="${r + 1}"><c r="A${r + 1}"><v>${r}</v></c></row>`).join("");
  const long = await extractDocument(makeXlsx([{ name: "Long", rows: many }]), "xlsx");
  assert.match(long.text, /\| 2000 \| 1999 \|\n\n\(7 more rows not shown\)$/);
});

test("pptx: slides in presentation order, title first, shapes in reading order, then speaker notes", async (t) => {
  const { put, read } = setup(t);
  const table = `<p:graphicFrame><p:nvGraphicFramePr/><p:xfrm><a:off x="500000" y="4000000"/></p:xfrm><a:graphic><a:graphicData><a:tbl>`
    + `<a:tr><a:tc><a:txBody><a:p><a:r><a:t>H1</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>H2</a:t></a:r></a:p></a:txBody></a:tc></a:tr>`
    + `<a:tr><a:tc><a:txBody><a:p><a:r><a:t>x</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>y</a:t></a:r><a:br/><a:r><a:t>z</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
  const deck = makePptx([
    { // Stored bottom-up and right-to-left: read top-down, left-to-right, title first, slide number left out.
      shapes: table + slideShape(["right box"], { at: [5_000_000, 1_500_000] }) + slideShape(["point one", "  sub point", "point two"], { placeholder: "body", at: [500_000, 1_500_000] })
        + slideShape(["Quarterly", "Review"], { placeholder: "title", at: [500_000, 300_000] }) + slideShape(["7"], { placeholder: "sldNum", at: [1, 1] }),
      notes: ["Say hello.", "Then stop."],
    },
    { shapes: "", hidden: true },
    { shapes: slideShape(["Thanks & goodbye"], { placeholder: "ctrTitle" }) },
  ]);
  const result = await read(put("deck.pptx", deck));
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /^\[PowerPoint presentation \(\.pptx\), 3 slides, /);
  assert.equal(body(result.text), [
    "## 第 1 页", "", "### Quarterly Review", "", "- point one", "    - sub point", "- point two", "", "right box", "",
    "| H1 | H2 |", "| --- | --- |", "| x | y<br>z |", "", "### 备注", "", "Say hello.", "", "Then stop.", "",
    "## 第 2 页 (hidden)", "", "(no text on this slide)", "", "## 第 3 页", "", "### Thanks & goodbye",
  ].join("\n"));

  const few = await extractDocument(makePptx(Array.from({ length: 5 }, (_, i) => ({ shapes: slideShape([`slide ${i + 1}`]) }))), "pptx", { limits: { slides: 2 } });
  assert.match(few.text, /^## 第 1 页\n\nslide 1\n\n## 第 2 页\n\nslide 2\n\n\(3 more slides not shown\)$/);
  assert.equal(few.count, 5);
});

test("pdf: text per page with page markers; pages without text are said so, and a scanned PDF plainly", async (t) => {
  const { put, read } = setup(t);
  const result = await read(put("paper.PDF", makePdf([["Hello PDF", "second (line)"], [], [], ["page four"]])));
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /^\[PDF document, 4 pages, 1 KiB\. Below is text extracted/);
  assert.equal(body(result.text), ["## 第 1 页", "", "Hello PDF", "second (line)", "", "## 第 2–3 页", "", "(no text on these pages; they may be scanned images)", "", "## 第 4 页", "", "page four"].join("\n"));

  const scanned = await read(put("scan.pdf", makePdf([[], [], []])));
  assert.equal(scanned.isError, undefined);
  assert.match(scanned.text, /^\[PDF document, 3 pages, /);
  assert.match(scanned.text, /No extractable text: none of the 3 pages has a text layer; it may be scanned images\./);
  assert.doesNotMatch(scanned.text, /第 1 页/);

  // Character maps come from the files shipped with pdf.js, never from a URL: GBK bytes in a font without embedded data.
  const chinese = await extractDocument(makePdf([["\xC4\xE3\xBA\xC3"]], { font: PDF_GBK_FONT }), "pdf");
  assert.equal(chinese.text, "## 第 1 页\n\n你好");

  const limited = await extractDocument(makePdf([["one"], ["two"], ["three"]]), "pdf", { limits: { pdfPages: 2 } });
  assert.match(limited.text, /## 第 2 页\n\ntwo\n\n\(1 more pages not shown: the page limit for one PDF was reached\)$/);
  assert.equal(limited.count, 3);

  await refused(makePdf([["secret"]], { encrypt: true }), "pdf", /password-protected \(encrypted\)/);
  await refused(Buffer.from("%PDF-1.7\nthis is not a pdf at all\n"), "pdf", /not a readable PDF: it is damaged or not a PDF/);
  assert.equal(await idle(), 0);
});

test("a large document is read in parts with offset and limit; the header comes first on every page", async (t) => {
  const { put, read } = setup(t);
  const paragraphs = Array.from({ length: 1500 }, (_, i) => wordParagraph(`Paragraph ${i + 1}: ${"lorem ipsum ".repeat(6)}`)).join("");
  put("long.docx", makeDocx(paragraphs));
  const extractions = countWorkers();
  const first = await read("long.docx");
  const [header, note, firstLine] = first.text.split("\n");
  assert.match(header, /^\[Showing lines 1-(\d+) of 2999\. Use offset=\d+ to continue\.\]$/);
  assert.match(note, /^\[Word document \(\.docx\), /);
  assert.match(firstLine, /^ {5}1\tParagraph 1: lorem/);
  assert.ok(first.text.length <= MAX_RESULT_CHARS);
  const next = Number(/Use offset=(\d+)/.exec(header)![1]);
  const second = await read("long.docx", { offset: next, limit: 3 });
  const lines = second.text.split("\n");
  assert.equal(lines[0], `[Showing lines ${next}-${next + 2} of 2999. Use offset=${next + 3} to continue.]`);
  assert.match(lines[1], /^\[Word document/);
  assert.equal(lines.length, 5);
  assert.match(lines.slice(2).join("\n"), new RegExp(`^ *${next}\\t`));
  const last = await read("long.docx", { offset: 2999 });
  assert.match(last.text, /^\[Word document[^\n]*\n {2}2999\tParagraph 1500: /);
  // Pages of one unchanged file come from one extraction; a changed file is extracted again.
  assert.equal(extractions(), 1);
  put("long.docx", makeDocx(wordParagraph("replaced") + paragraphs));
  assert.match((await read("long.docx", { limit: 1 })).text, /\n {5}1\treplaced$/);
  assert.equal(extractions(), 2);
  put("long.docx", makeDocx(paragraphs));
  const beyond = await read("long.docx", { offset: 4000 });
  assert.equal(beyond.isError, true);
  assert.match(beyond.text, /Offset 4000 is beyond the end \(2999 lines\)/);

  // One very long paragraph is continued over several lines, so every part of it can be reached by paging.
  put("one.docx", makeDocx(wordParagraph("word ".repeat(30_000))));
  const longLines: string[] = [];
  for (let offset = 1; offset;) {
    const page = await read("one.docx", { offset });
    assert.equal(page.isError, undefined, page.text);
    longLines.push(...body(page.text).split("\n"));
    offset = Number(/Use offset=(\d+) to continue/.exec(page.text)?.[1] ?? 0);
  }
  assert.ok(longLines.length > 30 && longLines.every((line) => line.length <= DOCUMENT_LIMITS.maxLineChars), `${longLines.length} lines`);
  assert.equal(longLines.join(" ").split(" ").filter(Boolean).length, 30_000);
});

test("size caps: documents up to 40 MiB are read, larger ones and too much text are refused or cut with a line", async (t) => {
  const { root, put, read } = setup(t);
  assert.equal(MAX_DOCUMENT_FILE_BYTES, 40 * 1024 * 1024);
  assert.equal(MAX_READ_FILE_BYTES, 10 * 1024 * 1024);
  // Above the 10 MiB limit of other files: a document with an 11 MiB picture inside is still read.
  const heavy = makeZip([{ name: "word/media/image1.png", data: crypto.randomBytes(11 * 1024 * 1024), method: 0 }]);
  const document = makeDocx(wordParagraph("small text, big picture"), { "word/media/image1.png": crypto.randomBytes(11 * 1024 * 1024) });
  assert.ok(document.length > MAX_READ_FILE_BYTES && heavy.length > MAX_READ_FILE_BYTES);
  assert.match(body((await read(put("heavy.docx", document))).text), /^small text, big picture$/);
  // Above 40 MiB nothing is parsed (a sparse file: only its first bytes exist).
  put("huge.xlsx", makeXlsx([{ name: "s", rows: "" }]));
  truncateSync(path.join(root, "huge.xlsx"), MAX_DOCUMENT_FILE_BYTES + 1);
  const huge = await read("huge.xlsx");
  assert.equal(huge.isError, true);
  assert.match(huge.text, /File is 41943041 bytes, above the 40MB limit for reading \.xlsx documents/);
  put("huge.pdf", makePdf([["x"]]));
  truncateSync(path.join(root, "huge.pdf"), MAX_DOCUMENT_FILE_BYTES + 1);
  assert.match((await read("huge.pdf")).text, /above the 40MB limit for reading \.pdf documents/);
  await assert.rejects(extractDocument(Buffer.alloc(MAX_DOCUMENT_FILE_BYTES + 1), "docx"), /above the 40MB limit/);

  // A table with more rows than fit: read without trouble, cut at the text limit.
  const tableRows = Array.from({ length: 200_000 }, (_, i) => `<w:tr><w:tc><w:p><w:r><w:t>cell ${i}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>${crypto.randomBytes(3).toString("hex")}</w:t></w:r></w:p></w:tc></w:tr>`).join("");
  const table = await extractDocument(makeDocx(`<w:tbl>${tableRows}</w:tbl>`), "docx");
  assert.equal(table.truncated, true);
  assert.match(table.text, /^\| cell 0 \| [0-9a-f]{6} \|\n\| --- \| --- \|\n\| cell 1 \| [0-9a-f]{6} \|\n/);
  assert.ok(table.text.length <= DOCUMENT_LIMITS.maxTextChars + 200);
  // The extracted text has its own limit, and says where it was cut.
  const cut = await extractDocument(makeDocx(Array.from({ length: 400 }, (_, i) => wordParagraph(`line ${i} ${"x".repeat(40)}`)).join("")), "docx", { limits: { maxTextChars: 2000 } });
  assert.equal(cut.truncated, true);
  assert.ok(cut.text.length < 2300);
  assert.match(cut.text, /\n\n\[The extracted text is cut here: the limit is 2000 characters\. The rest of the document is not shown\.\]$/);
});

test("other files are read as before; raw=true and a wrong first byte leave a document name to the ordinary rules", async (t) => {
  const { put, read } = setup(t);
  assert.equal(documentKind("a/b/Report.DocX"), "docx");
  assert.equal(documentKind("x.PDF"), "pdf");
  for (const name of ["notes.doc", "data.xls", "archive.zip", "docx", "report.docx.txt", "book.xlsm"]) assert.equal(documentKind(name), undefined, name);
  assert.equal(documentSignature("pdf", Buffer.from("junk before\n%PDF-1.4")), "document");
  assert.equal(documentSignature("docx", Buffer.from("%PDF-1.4")), undefined);

  assert.match((await read(put("plain.txt", "one\ntwo\n"))).text, /^ {5}1\tone\n {5}2\ttwo$/);
  assert.match((await read(put("data.bin", Buffer.from("abc\0def")))).text, /^Binary file \(\.bin, 7 bytes; NUL in the first 8000 bytes\)/);
  // A ZIP that is not named as a document, and a document read with raw=true: the binary description, as before.
  const document = makeDocx(wordParagraph("inside"));
  assert.match((await read(put("bundle.zip", document))).text, /^Binary file \(\.zip, /);
  const raw = await read(put("real.docx", document), { raw: true });
  assert.match(raw.text, /^Binary file \(\.docx, /);
  assert.doesNotMatch(raw.text, /inside/);
  // Text files that only carry a document's name are still text; an empty one is an empty file.
  assert.match((await read(put("fake.pdf", "just text\n"))).text, /^ {5}1\tjust text$/);
  assert.match((await read(put("fake.docx", "also text\n"))).text, /^ {5}1\talso text$/);
  assert.equal((await read(put("empty.xlsx", ""))).text, "(empty file)");
  // A password-protected Office file is an OLE container, not a ZIP: said plainly, nothing parsed.
  const protectedFile = await read(put("locked.docx", Buffer.concat([Buffer.from("d0cf11e0a1b11ae1", "hex"), Buffer.alloc(600)])));
  assert.equal(protectedFile.isError, true);
  assert.match(protectedFile.text, /locked\.docx is not a readable \.docx file: it is password-protected \(encrypted\), or an old binary Office file/);
  // A document without any text.
  assert.match((await read(put("blank.docx", makeDocx("")))).text, /^\[Word document[^\n]*\n\(no text in this document\)$/);
});

test("hostile archives are refused with a reason: bombs, too many entries, encryption, ZIP64, damage, path tricks", async () => {
  const content = { name: "word/document.xml", data: `<w:document ${W}><w:body>${wordParagraph("x")}</w:body></w:document>` };
  // A decompression bomb: 64 MiB of zeros in 62 KiB. Stopped at the ratio limit, long before it is all inflated.
  const zeros = Buffer.alloc(64 * 1024 * 1024);
  const bomb = makeZip([{ name: "word/document.xml", data: zeros }]);
  assert.ok(bomb.length < 100_000);
  await refused(bomb, "docx", /word\/document\.xml expands more than 200 times \(a decompression bomb, or a damaged file\)/);
  // The same bytes lying about their size in the directory are measured as they come out.
  await refused(makeZip([{ name: "word/document.xml", data: zeros, size: 10 }]), "docx", /expands more than 200 times/);
  // Many parts that each stay under the ratio: the total read is bounded too.
  const noisy = `<w:document ${W}><w:body>${wordParagraph(crypto.randomBytes(40_000).toString("hex"))}</w:body></w:document>`;
  await refused(makeDocx("", { "word/document.xml": noisy, "word/styles.xml": noisy, "word/numbering.xml": noisy }), "docx", /content is larger than the read limit|expands to more than/, { zipTotalBytes: 150_000 });
  // One part larger than the per-entry limit is read up to the limit, and the cut is said.
  const partial = await extractDocument(makeDocx(Array.from({ length: 200 }, (_, i) => wordParagraph(`row ${i}`)).join("")), "docx", { limits: { zipEntryBytes: 4000 } });
  assert.match(partial.text, /^row 0\n\nrow 1\n/);
  assert.match(partial.text, /\(this part of the document is larger than the read limit; the rest of it is not shown\)$/);
  assert.doesNotMatch(partial.text, /row 199/);

  const many = makeZip(Array.from({ length: DOCUMENT_LIMITS.zipEntries + 1 }, (_, i) => ({ name: `f${i}`, data: "", method: 0 })));
  await refused(many, "docx", /The archive has 10001 entries, above the limit of 10000; it was not read/);
  await refused(makeZip([{ ...content, flags: 0x801 }]), "docx", /encrypted \(password-protected\)/);
  await refused(makeZip([content], { zip64: true }), "docx", /ZIP64 archive, which is not supported/);
  await refused(makeZip([content], { count: 0xffff }), "xlsx", /ZIP64 archive, which is not supported/);
  await refused(makeZip([content, { name: "../../evil.xml", data: "x" }]), "docx", /unsafe path/);
  await refused(makeZip([content, { name: "/etc/passwd", data: "x" }]), "docx", /unsafe path/);
  await refused(makeZip([content, { name: "word\\document.xml", data: "x" }]), "docx", /unsafe path/);
  await refused(makeZip([content, { name: "Word/Document.xml", data: "other" }]), "docx", /two entries with the same name/);
  await refused(makeZip([{ ...content, method: 12 }]), "docx", /uses compression method 12; only "stored" and "deflate" are supported/);

  const good = makeDocx(wordParagraph("fine"));
  await refused(good.subarray(0, good.length - 40), "docx", /damaged or is not a ZIP-based Office file \(no ZIP directory\)/);
  await refused(Buffer.concat([Buffer.from("PK\x03\x04"), crypto.randomBytes(4096)]), "pptx", /damaged or is not a ZIP-based Office file/);
  await refused(makeZip([{ ...content, crc: 12345 }]), "docx", /word\/document\.xml does not match its checksum/);
  const flipped = Buffer.from(makeZip([{ name: "word/document.xml", data: crypto.randomBytes(2000).toString("hex") }]));
  flipped.fill(0xff, 60, 90);
  await refused(flipped, "docx", /cannot be decompressed|does not match its checksum/);
  // A valid ZIP of the wrong kind, and an archive comment after the directory.
  await refused(makeXlsx([{ name: "s", rows: "" }]), "docx", /not a readable Word document: the archive has no word\/document\.xml/);
  await refused(makeDocx(wordParagraph("fine")), "pptx", /not a readable PowerPoint presentation/);
  assert.equal((await extractDocument(makeZip([content], { comment: "made by a test" }), "docx")).text, "x");
  assert.equal(await idle(), 0);
});

test("XML tricks: no DTD is read, no entity is expanded, only predefined entities and character references are decoded", async () => {
  const laughs = `<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol1 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">`
    + Array.from({ length: 8 }, (_, i) => `<!ENTITY lol${i + 2} "${`&lol${i + 1};`.repeat(10)}">`).join("")
    + `<!ENTITY xxe SYSTEM "file:///etc/passwd"><!ENTITY % remote SYSTEM "http://127.0.0.1:9/evil.dtd"> %remote;]>`;
  const paragraph = `<w:p><w:r><w:t>A&lol9;B &xxe; C&amp;D &lt;tag&gt; &#65;&#x4E2D; &amp;lt; &#0;&#xD800;&#1114112;</w:t></w:r></w:p><w:p><w:r><w:t><![CDATA[raw <b> &amp; text]]></w:t></w:r></w:p><!-- <w:p><w:r><w:t>commented out</w:t></w:r></w:p> -->`;
  const result = await extractDocument(makeDocx(paragraph, {}, laughs), "docx");
  assert.equal(result.text, "A&lol9;B &xxe; C&D <tag> A中 &lt; ���\n\nraw <b> &amp; text");
  // The same in a sheet's shared strings and a slide.
  const sheet = await extractDocument(makeXlsx([{ name: "s", rows: `<row r="1"><c r="A1" t="s"><v>0</v></c></row>` }], {
    files: { "xl/sharedStrings.xml": `<?xml version="1.0"?>${laughs}<sst><si><t>&lol9; &xxe; ok&amp;</t></si></sst>` } }), "xlsx");
  assert.match(sheet.text, /\| 1 \| &lol9; &xxe; ok& \|$/);
  // External targets in relationships are never followed or opened: the part simply is not there.
  const external = makeDocx(wordParagraph("body"), { "word/_rels/document.xml.rels": `<Relationships><Relationship Id="rId1" Type="x/styles" Target="file:///etc/passwd" TargetMode="External"/><Relationship Id="rId2" Type="x/footnotes" Target="../../../../etc/hosts"/></Relationships>` });
  assert.equal((await extractDocument(external, "docx")).text, "body");

  const { scan, attr, prefixed, unescape, decode } = createXmlTools();
  const seen: string[] = [];
  scan(`<?xml version="1.0"?><a:root x="1>2" y='a"b'><b:leaf w:val="v&amp;1" id="plain" r:id="rId7"/>text<!--c--><![CDATA[<raw>]]></a:root>`, (kind, name, source) => { seen.push(`${kind}:${name}:${source}`); });
  assert.deepEqual(seen, [`1:root: x="1>2" y='a"b'`, `3:leaf: w:val="v&amp;1" id="plain" r:id="rId7"/`, "4::text", "5::<raw>", "2:root:"]);
  assert.equal(attr(` w:val="v&amp;1" id="plain" r:id="rId7"`, "val"), "v&1");
  assert.equal(attr(` w:val="v" id="plain" r:id="rId7"`, "id"), "plain");
  assert.equal(prefixed(` id="plain" r:id="rId7"`, "id"), "rId7");
  assert.equal(attr(` sheetId="3"`, "id"), undefined);
  assert.equal(unescape("&amp;amp; &unknown; &#x41;"), "&amp; &unknown; A");
  assert.equal(decode(Buffer.from([0xff, 0xfe, 0x3c, 0x00, 0x61, 0x00, 0x2f, 0x00, 0x3e, 0x00])), "<a/>");
  assert.equal(decode(Buffer.from([0xfe, 0xff, 0x00, 0x3c, 0x00, 0x61, 0x00, 0x2f, 0x00, 0x3e])), "<a/>");
  // A tag built to make a scanner look at the same characters again and again is read once (200,000 quoted ">").
  const started = Date.now();
  let tags = 0;
  scan(`<a ${'x=">" '.repeat(200_000)}/><b/>`, () => { tags++; });
  assert.equal(tags, 2);
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
  // An unterminated tag, comment or DOCTYPE ends the scan instead of looping or throwing.
  for (const broken of ["<a><b", "<a><!-- never closed", "<!DOCTYPE x [ <!ENTITY a 'b'", `<a x="unclosed><b/>`]) assert.equal(scan(broken, () => {}), broken.length);
});

test("the ZIP reader measures what it inflates, not what the directory declares", async () => {
  const text = createTextTools({ preview: false, zh: false, maxChars: 1000, maxLineChars: 100, rowChars: 1000, cellChars: 100, columns: 10 });
  const reader = createZipReader(createRequire(import.meta.url), text.fail);
  const limits = { entries: 10, entryBytes: 1000, totalBytes: 2500, ratio: 50, ratioFloorBytes: 100 };
  const archive = reader.open(makeZip([
    { name: "a.xml", data: crypto.randomBytes(400).toString("hex") }, { name: "big.xml", data: crypto.randomBytes(900).toString("hex") },
    { name: "stored.bin", data: "stored as it is", method: 0 }, { name: "folder/", data: "", method: 0 }, { name: "zeros.xml", data: Buffer.alloc(100_000) },
  ]), limits);
  assert.deepEqual(archive.names, ["a.xml", "big.xml", "stored.bin", "zeros.xml"]);
  assert.equal(archive.has("A.XML"), true);
  assert.equal(await archive.read("missing.xml"), undefined);
  const a = await archive.read("a.xml");
  assert.equal(a!.data.length, 800);
  assert.equal(a!.truncated, false);
  assert.equal((await archive.read("stored.bin"))!.data.toString(), "stored as it is");
  const big = await archive.read("big.xml");
  assert.deepEqual([big!.data.length, big!.truncated], [1000, true]);
  assert.equal(archive.left(), 2500 - 800 - 15 - 1000);
  await assert.rejects(archive.read("zeros.xml"), /expands more than 50 times/);
  // What is left of the total bounds the next read; after that nothing more is read.
  const again = await archive.read("a.xml");
  assert.deepEqual([again!.data.length, again!.truncated], [685, true]);
  await assert.rejects(archive.read("a.xml"), /expands to more than 0 MiB/);
  assert.equal(zlib.inflateRawSync(zlib.deflateRawSync(Buffer.from("zlib works"))).toString(), "zlib works");
});

test("reading stops at the time limit, at the memory limit and when cancelled; the worker thread is gone afterwards", async () => {
  // A PDF whose one content stream inflates to 600 MiB: pdf.js would take it all. The process is watched instead.
  const deflated = await new Promise<Buffer>((resolve) => {
    const stream = zlib.createDeflate({ level: 9 });
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => resolve(Buffer.concat(chunks)));
    const block = Buffer.alloc(1024 * 1024, 0x20);
    for (let i = 0; i < 600; i++) stream.write(block);
    stream.end("BT /F1 12 Tf (end) Tj ET");
  });
  const bomb = makePdf([[]], { stream: { data: deflated, filter: "FlateDecode" } });
  assert.ok(bomb.length < 1024 * 1024);
  const before = process.memoryUsage.rss();
  await refused(bomb, "pdf", /needed too much memory and was stopped; nothing was extracted/, { memoryGrowthBytes: 96 * 1024 * 1024 });
  assert.ok(process.memoryUsage.rss() - before < 600 * 1024 * 1024, "stopped long before the stream was inflated");

  const slow = makePdf(Array.from({ length: 400 }, (_, i) => [`page ${i}`]));
  const started = Date.now();
  await refused(slow, "pdf", /took longer than 0\.001 seconds and was stopped; nothing was extracted/, { timeoutMs: 1 });
  assert.ok(Date.now() - started < 5000);
  // The softer limit stops between pages or parts: what was read is kept, and the rest is said to be missing.
  await refused(slow, "pdf", /ran out of time before its first page; nothing was extracted/, { softTimeoutMs: -1 });
  const deck = await extractDocument(makePptx([{ shapes: slideShape(["never read"]) }, { shapes: "" }]), "pptx", { limits: { softTimeoutMs: -1 } });
  assert.equal(deck.text, "(stopped here: the time or size limit for reading this document was reached; the rest is not shown) (2 more slides)");

  const controller = new AbortController();
  const pending = extractDocument(slow, "pdf", { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /Reading the document was cancelled/);
  // The same through read_file: stopping the call, or interrupting the workspace's foreground work, ends the read.
  const root = mkdtempSync(path.join(os.tmpdir(), "hc-documents-stop-"));
  const ws = new Workspace(root);
  try {
    writeFileSync(path.join(root, "slow.pdf"), slow);
    const stop = new AbortController();
    const call = ws.run("read_file", { path: "slow.pdf" }, { signal: stop.signal });
    stop.abort();
    const stopped = await call;
    assert.equal(stopped.isError, true);
    assert.match(stopped.text, /Reading the document was cancelled/);
    const second = ws.run("read_file", { path: "slow.pdf" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await ws.interruptForeground();
    const interrupted = await second;
    assert.ok(interrupted.isError ? /cancelled/.test(interrupted.text) : /第 1 页/.test(interrupted.text), interrupted.text.slice(0, 200));
    assert.match((await ws.run("read_file", { path: "slow.pdf", limit: 3 })).text, /## 第 1 页/);
  } finally { await ws.close(); rmSync(root, { recursive: true, force: true }); }
  // Several at once are read one after another; each gets its own answer.
  const results = await Promise.all([extractDocument(makeDocx(wordParagraph("one")), "docx"), extractDocument(makePdf([["two"]]), "pdf"), extractDocument(makeDocx(wordParagraph("three")), "docx")]);
  assert.deepEqual(results.map((r) => r.text), ["one", "## 第 1 页\n\ntwo", "three"]);
  assert.equal(await idle(), 0);
});

test("the parsing code starts no process, opens no connection, writes no file and evaluates nothing", () => {
  // A tripwire on the source: the worker's code is these files and nothing else (it has no imports at run time).
  const sources = ["text", "xml", "zip", "office", "pdf", "worker"].map((name) => readFileSync(new URL(`../src/client/documents/${name}.ts`, import.meta.url), "utf8")).join("\n");
  assert.doesNotMatch(sources, /child_process|node:net|node:http|node:https|node:dgram|node:vm|\beval\(|new Function|writeFile|createWriteStream|\bspawn|execFile|\.write\(/);
  // Only these modules are asked for, and the worker is started without the environment and with its output discarded.
  assert.deepEqual([...new Set([...sources.matchAll(/nodeRequire\("([^"]+)"\)/g)].map((match) => match[1]))].sort(), ["node:fs/promises", "node:path", "node:worker_threads", "node:zlib"]);
  assert.match(readFileSync(new URL("../src/client/documents.ts", import.meta.url), "utf8"), /env: \{\}, stdout: true, stderr: true/);
});

test("preview text is escaped Markdown with Chinese notes; the same extraction otherwise", async () => {
  const body = [
    wordParagraph("# not a heading"), wordParagraph("*not bold* _nor this_ `nor code`"), wordParagraph("![img](https://example.invalid/t.png) [link](https://example.invalid) <script>alert(1)</script>"),
    wordParagraph("- not a list"), wordParagraph("1. not numbered"), wordParagraph("&copy; a|b ~~x~~"), wordParagraph("Real heading", { style: "Heading1" }), wordTable([["a|b", "*c*"], ["line1\nline2", "d"]]),
  ].join("");
  const preview = await extractDocument(makeDocx(body), "docx", { preview: true });
  assert.equal(preview.text, [
    "\\# not a heading", "", "\\*not bold\\* \\_nor this\\_ \\`nor code\\`", "",
    "!\\[img\\](https://example.invalid/t.png) \\[link\\](https://example.invalid) \\<script\\>alert(1)\\</script\\>", "",
    "\\- not a list", "", "1\\. not numbered", "", "\\&copy; a\\|b \\~\\~x\\~\\~", "", "# Real heading", "",
    "| a\\|b | \\*c\\* |", "| --- | --- |", "| line1 ↵ line2 | d |",
  ].join("\n"));
  const sheet = await extractDocument(makeXlsx([{ name: "名单", rows: Array.from({ length: 5 }, (_, r) => `<row r="${r + 1}"><c r="A${r + 1}"><v>${r}</v></c></row>`).join(""), state: "hidden" }]), "xlsx", { preview: true, limits: { sheetRows: 2 } });
  assert.match(sheet.text, /^## 工作表 1：名单（隐藏）\n/);
  assert.match(sheet.text, /（还有 3 行没有显示）$/);
  await assert.rejects(extractDocument(makeZip([{ name: "x", data: "y", flags: 1 }]), "docx", { preview: true }), /这个文件有密码保护，读不了/);
});
