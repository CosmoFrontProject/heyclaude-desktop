// Small documents built in memory for the tests: a ZIP writer (with the knobs a hostile archive needs), minimal
// .docx/.xlsx/.pptx packages and a minimal PDF. Nothing here is a real Office or PDF writer.
import zlib from "node:zlib";

export interface ZipEntry {
  name: string;
  data: string | Buffer;
  /** 8 = deflate (default), 0 = stored; anything else is written as given, with the data stored. */
  method?: number;
  /** General purpose flags (bit 0 = encrypted, bit 11 = UTF-8 name). */
  flags?: number;
  /** Lies for the directory: checksum and uncompressed size. */
  crc?: number;
  size?: number;
}

/** A ZIP archive. `count` overrides the entry count in the end record; `zip64` puts a ZIP64 locator before it. */
export function makeZip(entries: ZipEntry[], options: { count?: number; zip64?: boolean; comment?: string } = {}): Buffer {
  const parts: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const method = entry.method ?? 8;
    const packed = method === 8 ? zlib.deflateRawSync(data) : data;
    const name = Buffer.from(entry.name, "utf8");
    const flags = entry.flags ?? 0x800;
    const crc = entry.crc ?? zlib.crc32(data);
    const size = entry.size ?? data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(size, 22); local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(flags, 8); central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(size, 24); central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    parts.push(local, name, packed);
    directory.push(central, name);
    offset += 30 + name.length + packed.length;
  }
  const directoryBytes = Buffer.concat(directory);
  const comment = Buffer.from(options.comment ?? "", "utf8");
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(options.count ?? entries.length, 8); end.writeUInt16LE(options.count ?? entries.length, 10);
  end.writeUInt32LE(directoryBytes.length, 12); end.writeUInt32LE(offset, 16); end.writeUInt16LE(comment.length, 20);
  const locator = Buffer.alloc(options.zip64 ? 20 : 0);
  if (options.zip64) locator.writeUInt32LE(0x07064b50, 0);
  return Buffer.concat([...parts, directoryBytes, locator, end, comment]);
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const escapeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const relationships = (items: Array<[id: string, type: string, target: string]>) =>
  `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`).join("")}</Relationships>`;
const packageFiles = (main: string): ZipEntry[] => [
  { name: "[Content_Types].xml", data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>` },
  { name: "_rels/.rels", data: relationships([["rId1", "officeDocument", main]]) },
];

// ---- Word ----

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
/** One paragraph: `style` is a style id, `list` a [numId, level] pair. */
export function wordParagraph(text: string, options: { style?: string; list?: [number, number]; raw?: string } = {}): string {
  const properties = (options.style ? `<w:pStyle w:val="${options.style}"/>` : "")
    + (options.list ? `<w:numPr><w:ilvl w:val="${options.list[1]}"/><w:numId w:val="${options.list[0]}"/></w:numPr>` : "");
  return `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ""}<w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>${options.raw ?? ""}</w:p>`;
}
export function wordTable(rows: string[][]): string {
  return `<w:tbl><w:tblPr/>${rows.map((row) => `<w:tr>${row.map((cell) => `<w:tc><w:tcPr/>${cell.split("\n").map((line) => wordParagraph(line)).join("")}</w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`;
}
export const WORD_STYLES = `${XML}<w:styles ${W}>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="2"><w:name w:val="heading 2"/></w:style>
<w:style w:type="paragraph" w:styleId="Sub"><w:name w:val="My Sub"/><w:basedOn w:val="2"/></w:style>
</w:styles>`;
/** List 1 is bullets; list 2 counts (decimal, then letters one level down). */
export const WORD_NUMBERING = `${XML}<w:numbering ${W}>
<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>
<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="lowerLetter"/></w:lvl></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`;
/** A .docx whose body is `body` (paragraphs and tables as XML). `files` adds or replaces parts by name. */
export function makeDocx(body: string, files: Record<string, string | Buffer> = {}, documentPrefix = ""): Buffer {
  const parts: Record<string, string | Buffer> = {
    "word/document.xml": `${XML}${documentPrefix}<w:document ${W}><w:body>${body}<w:sectPr/></w:body></w:document>`,
    "word/_rels/document.xml.rels": relationships([["rId1", "styles", "styles.xml"], ["rId2", "numbering", "numbering.xml"], ["rId3", "footnotes", "footnotes.xml"]]),
    "word/styles.xml": WORD_STYLES,
    "word/numbering.xml": WORD_NUMBERING,
    ...files,
  };
  return makeZip([...packageFiles("word/document.xml"), ...Object.entries(parts).map(([name, data]) => ({ name, data }))]);
}

// ---- Excel ----

const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
export interface SheetFixture { name: string; rows: string; state?: string }
/** A .xlsx: each sheet's `rows` is the inside of <sheetData>. `styles` is the inside of <styleSheet>. */
export function makeXlsx(sheets: SheetFixture[], options: { strings?: string[]; styles?: string; date1904?: boolean; files?: Record<string, string | Buffer> } = {}): Buffer {
  const parts: Record<string, string | Buffer> = {
    "xl/workbook.xml": `${XML}<workbook ${S} xmlns:r="${REL}"><workbookPr${options.date1904 ? ' date1904="1"' : ""}/><sheets>${sheets.map((sheet, i) =>
      `<sheet name="${escapeXml(sheet.name)}" sheetId="${i + 1}"${sheet.state ? ` state="${sheet.state}"` : ""} r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": relationships([
      ...sheets.map((_, i): [string, string, string] => [`rId${i + 1}`, "worksheet", `worksheets/sheet${i + 1}.xml`]),
      ["rIdS", "sharedStrings", "sharedStrings.xml"], ["rIdY", "styles", "styles.xml"]]),
    "xl/sharedStrings.xml": `${XML}<sst ${S}>${(options.strings ?? []).map((text) => `<si><t xml:space="preserve">${escapeXml(text)}</t></si>`).join("")}</sst>`,
    "xl/styles.xml": `${XML}<styleSheet ${S}>${options.styles ?? ""}</styleSheet>`,
  };
  sheets.forEach((sheet, i) => { parts[`xl/worksheets/sheet${i + 1}.xml`] = `${XML}<worksheet ${S}><dimension ref="A1"/><sheetData>${sheet.rows}</sheetData></worksheet>`; });
  Object.assign(parts, options.files);
  return makeZip([...packageFiles("xl/workbook.xml"), ...Object.entries(parts).map(([name, data]) => ({ name, data }))]);
}

// ---- PowerPoint ----

const P = `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}"`;
/** A text shape: `placeholder` is its type ("title", "body", …), `at` its position, `paragraphs` its lines ("  x" = level 1). */
export function slideShape(paragraphs: string[], options: { placeholder?: string; at?: [number, number] } = {}): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="2" name="s"/><p:cNvSpPr/><p:nvPr>${options.placeholder ? `<p:ph type="${options.placeholder}"/>` : ""}</p:nvPr></p:nvSpPr>`
    + `<p:spPr>${options.at ? `<a:xfrm><a:off x="${options.at[0]}" y="${options.at[1]}"/><a:ext cx="100" cy="100"/></a:xfrm>` : ""}</p:spPr>`
    + `<p:txBody><a:bodyPr/>${paragraphs.map((line) => { const level = /^ */.exec(line)![0].length / 2; return `<a:p>${level ? `<a:pPr lvl="${level}"/>` : ""}<a:r><a:rPr lang="en-US"/><a:t>${escapeXml(line.trim())}</a:t></a:r></a:p>`; }).join("")}</p:txBody></p:sp>`;
}
export interface SlideFixture { shapes: string; notes?: string[]; hidden?: boolean }
export function makePptx(slides: SlideFixture[], files: Record<string, string | Buffer> = {}): Buffer {
  const parts: Record<string, string | Buffer> = {
    // Slides are listed in reverse part order on purpose: the presentation decides the order, not the file names.
    "ppt/presentation.xml": `${XML}<p:presentation ${P}><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join("")}</p:sldIdLst></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": relationships(slides.map((_, i): [string, string, string] => [`rId${i + 1}`, "slide", `slides/slide${slides.length - i}.xml`])),
  };
  slides.forEach((slide, i) => {
    const number = slides.length - i;
    parts[`ppt/slides/slide${number}.xml`] = `${XML}<p:sld ${P}${slide.hidden ? ' show="0"' : ""}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>${slide.shapes}</p:spTree></p:cSld></p:sld>`;
    if (slide.notes) {
      parts[`ppt/slides/_rels/slide${number}.xml.rels`] = relationships([["rId1", "notesSlide", `../notesSlides/notesSlide${number}.xml`]]);
      parts[`ppt/notesSlides/notesSlide${number}.xml`] = `${XML}<p:notes ${P}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>${slideShape(["1"], { placeholder: "sldNum" })}${slideShape(slide.notes, { placeholder: "body" })}</p:spTree></p:cSld></p:notes>`;
    }
  });
  Object.assign(parts, files);
  return makeZip([...packageFiles("ppt/presentation.xml"), ...Object.entries(parts).map(([name, data]) => ({ name, data }))]);
}

// ---- PDF ----

/** A Type0 font without embedded data that needs pdf.js's packed character maps: GBK bytes become Chinese text. */
export const PDF_GBK_FONT = "<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /GBK-EUC-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light "
  + "/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /FontDescriptor << /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [0 0 1000 1000] "
  + "/ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 80 >> /DW 1000 >>] >>";

/**
 * A PDF with one page per item of `pages`; each page shows its lines of text (Latin-1 bytes), an empty array is a
 * page without any text (as a scanned page is). `encrypt` adds an encryption dictionary no password opens;
 * `stream` replaces the first page's content with these bytes (already encoded) and the given filter.
 */
export function makePdf(pages: string[][], options: { font?: string; encrypt?: boolean; stream?: { data: Buffer; filter: string } } = {}): Buffer {
  const objects: Buffer[] = [];
  const add = (body: string | Buffer) => { objects.push(Buffer.isBuffer(body) ? body : Buffer.from(body, "latin1")); return objects.length; };
  const catalog = add(""), tree = add("");
  const font = add(options.font ?? "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const kids = pages.map((lines, index) => {
    let content: number;
    if (index === 0 && options.stream) {
      content = add(Buffer.concat([Buffer.from(`<< /Length ${options.stream.data.length} /Filter /${options.stream.filter} >>\nstream\n`, "latin1"), options.stream.data, Buffer.from("\nendstream", "latin1")]));
    } else {
      const text = lines.length ? `BT /F1 12 Tf 72 760 Td 14 TL ${lines.map((line) => `(${line.replace(/[\\()]/g, "\\$&")}) Tj T*`).join(" ")} ET` : "";
      content = add(`<< /Length ${Buffer.byteLength(text, "latin1")} >>\nstream\n${text}\nendstream`);
    }
    return add(`<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`);
  });
  objects[catalog - 1] = Buffer.from(`<< /Type /Catalog /Pages ${tree} 0 R >>`, "latin1");
  objects[tree - 1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map((kid) => `${kid} 0 R`).join(" ")}] /Count ${kids.length} >>`, "latin1");
  const encrypt = options.encrypt ? add(`<< /Filter /Standard /V 1 /R 2 /O <${"5a".repeat(32)}> /U <${"a5".repeat(32)}> /P -44 >>`) : 0;
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1")];
  const offsets: number[] = [];
  let at = parts[0].length;
  objects.forEach((body, index) => {
    offsets.push(at);
    const object = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`, "latin1"), body, Buffer.from("\nendobj\n", "latin1")]);
    parts.push(object);
    at += object.length;
  });
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`
    + `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R${encrypt ? ` /Encrypt ${encrypt} 0 R /ID [<${"01".repeat(16)}> <${"01".repeat(16)}>]` : ""} >>\nstartxref\n${at}\n%%EOF\n`, "latin1"));
  return Buffer.concat(parts);
}
