// Text of .docx, .xlsx and .pptx files as Markdown: headings, paragraphs, lists and tables; sheets as tables; slides
// with their notes. Only text is read: no images, charts, layout, macros or embedded objects, and nothing is executed.
// Self-contained (no imports at run time): the function's source is the worker's code, see ../documents.ts.
import type { XmlTools } from "./xml.js";
import type { DocumentOutput, TextTools } from "./text.js";
import type { ZipArchive } from "./zip.js";

export interface OfficeLimits {
  sheetRows: number;
  sheetColumns: number;
  workbookCells: number;
  sheets: number;
  slides: number;
  /** Date.now() after which no further part is started. */
  deadline: number;
}
/** Pages (as last saved by Word), sheets or slides. */
export interface OfficeInfo { count?: number }

export function createOfficeExtractors(xml: XmlTools, text: TextTools, limits: OfficeLimits) {
  const { scan, attr, prefixed, unescape, decode } = xml;
  const { say, fail } = text;
  const integer = (value: string | undefined): number | undefined => {
    const n = value === undefined ? NaN : parseInt(value, 10);
    return Number.isFinite(n) ? n : undefined;
  };
  const SMALL_PART = 16 * 1024 * 1024;
  const late = () => Date.now() > limits.deadline;
  const stoppedNote = () => say("(stopped here: the time or size limit for reading this document was reached; the rest is not shown)", "（读取已到时间或大小上限，后面的没有显示）");
  const cutNote = () => say("(this part of the document is larger than the read limit; the rest of it is not shown)", "（这一部分超过读取上限，后面的没有显示）");

  async function part(zip: ZipArchive, name: string, limit?: number): Promise<{ xml: string; truncated: boolean } | undefined> {
    if (!zip.has(name) || zip.left() <= 0) return undefined;
    const got = await zip.read(name, limit);
    return got && { xml: decode(got.data), truncated: got.truncated };
  }

  /** A relationship target, resolved against the folder of the part it belongs to. Only ever used as an entry name. */
  const resolveTarget = (base: string, target: string): string => {
    let path = target;
    try { path = decodeURIComponent(target); } catch { /* keep as written */ }
    const parts = path.startsWith("/") ? [] : base.split("/").slice(0, -1);
    for (const segment of path.split("/")) {
      if (!segment || segment === ".") continue;
      if (segment === "..") parts.pop(); else parts.push(segment);
    }
    return parts.join("/");
  };
  interface Relationship { id: string; type: string; target: string }
  async function relationships(zip: ZipArchive, partName: string): Promise<Relationship[]> {
    const slash = partName.lastIndexOf("/");
    const rels = await part(zip, `${partName.slice(0, slash + 1)}_rels/${partName.slice(slash + 1)}.rels`, SMALL_PART);
    const out: Relationship[] = [];
    if (rels) scan(rels.xml, (kind, name, source) => {
      if ((kind === 1 || kind === 3) && name === "Relationship" && attr(source, "TargetMode") !== "External") {
        out.push({ id: attr(source, "Id") ?? "", type: attr(source, "Type") ?? "", target: resolveTarget(partName, attr(source, "Target") ?? "") });
      }
    });
    return out;
  }
  const wrongKind = (what: string, fallback: string) => fail(`This is not a readable ${what}: the archive has no ${fallback}. It may be damaged, or another kind of file with this extension.`,
    `不是可读的 ${what}：压缩包里没有 ${fallback}，文件可能已损坏或类型不对`);
  /** The package's main part: the one its root relationships name, or the usual place. */
  async function mainPart(zip: ZipArchive, fallback: string, what: string): Promise<string> {
    const main = (await relationships(zip, "")).find((r) => r.type.endsWith("/officeDocument"))?.target ?? fallback;
    if (zip.has(main)) return main;
    if (zip.has(fallback)) return fallback;
    throw wrongKind(what, fallback);
  }
  /** A workbook named .docx has a main part too: the root element says which kind of file this is. */
  const assertRoot = (source: string, root: string, what: string, fallback: string) => {
    let found = "";
    scan(source, (kind, name) => { if (kind === 1 || kind === 3) { found = name; return true; } });
    if (found !== root) throw wrongKind(what, fallback);
  };

  // ---- Word ----

  interface WordStyle { level?: number; numId?: string; ilvl?: number }
  async function wordStyles(zip: ZipArchive, name: string): Promise<Map<string, WordStyle>> {
    interface Raw { name?: string; basedOn?: string; outline?: number; numId?: string; ilvl?: number }
    const raw = new Map<string, Raw>();
    const styles = await part(zip, name, SMALL_PART);
    let id: string | undefined, current: Raw = {};
    if (styles) scan(styles.xml, (kind, tag, source) => {
      if (kind === 2) { if (tag === "style" && id !== undefined) { raw.set(id, current); id = undefined; } return; }
      if (kind > 3) return;
      if (tag === "style") { id = attr(source, "styleId"); current = {}; }
      else if (id === undefined) return;
      else if (tag === "name") current.name ??= attr(source, "val");
      else if (tag === "basedOn") current.basedOn = attr(source, "val");
      else if (tag === "outlineLvl") current.outline = integer(attr(source, "val"));
      else if (tag === "numId") current.numId = attr(source, "val");
      else if (tag === "ilvl") current.ilvl = integer(attr(source, "val"));
    });
    const out = new Map<string, WordStyle>();
    for (const styleId of raw.keys()) {
      const style: WordStyle = {};
      let at: string | undefined = styleId;
      for (let hops = 0; at !== undefined && hops < 12; hops++) {
        const entry = raw.get(at);
        if (!entry) break;
        if (style.level === undefined) {
          const heading = /^heading ([1-9])$/i.exec(entry.name ?? "");
          if (entry.outline !== undefined && entry.outline >= 0 && entry.outline < 9) style.level = entry.outline + 1;
          else if (heading) style.level = Number(heading[1]);
          else if (/^title$/i.test(entry.name ?? "")) style.level = 1;
        }
        if (style.numId === undefined && entry.numId !== undefined) { style.numId = entry.numId; style.ilvl = entry.ilvl; }
        at = entry.basedOn;
      }
      out.set(styleId, style);
    }
    return out;
  }

  /** Whether a list level counts (1. 2. 3.) or is a bullet. */
  async function wordNumbering(zip: ZipArchive, name: string): Promise<(numId: string, level: number) => boolean> {
    const formats = new Map<string, Map<number, string>>(), lists = new Map<string, string>();
    const numbering = await part(zip, name, SMALL_PART);
    let abstract: string | undefined, level: number | undefined, list: string | undefined;
    if (numbering) scan(numbering.xml, (kind, tag, source) => {
      if (kind === 2) { if (tag === "abstractNum") abstract = undefined; else if (tag === "num") list = undefined; return; }
      if (kind > 3) return;
      if (tag === "abstractNum") { abstract = attr(source, "abstractNumId"); level = undefined; }
      else if (tag === "lvl") level = integer(attr(source, "ilvl"));
      else if (tag === "numFmt" && abstract !== undefined && level !== undefined) {
        let levels = formats.get(abstract);
        if (!levels) formats.set(abstract, levels = new Map());
        levels.set(level, attr(source, "val") ?? "");
      } else if (tag === "num") list = attr(source, "numId");
      else if (tag === "abstractNumId" && list !== undefined) lists.set(list, attr(source, "val") ?? "");
    });
    return (numId, at) => {
      const format = formats.get(lists.get(numId) ?? "")?.get(at);
      return format !== undefined && format !== "bullet" && format !== "none";
    };
  }

  // Subtrees that are not part of the text as it reads now: the fallback copy of a drawing, tracked deletions and
  // moves, earlier formatting kept for change tracking, and phonetic guides.
  const WORD_SKIP = new Set(["Fallback", "del", "moveFrom", "pPrChange", "rPrChange", "tblPrChange", "trPrChange", "tcPrChange", "sectPrChange", "rt"]);

  function wordWalker(styles: Map<string, WordStyle>, ordered: (numId: string, level: number) => boolean, out: DocumentOutput) {
    interface Paragraph { parts: string[]; style?: string; outline?: number; numId?: string; ilvl?: number }
    const counters = new Map<string, number[]>();

    const emit = (paragraph: Paragraph, raw: string) => {
      const style = paragraph.style !== undefined ? styles.get(paragraph.style) : undefined;
      const level = paragraph.outline !== undefined ? (paragraph.outline >= 0 && paragraph.outline < 9 ? paragraph.outline + 1 : undefined) : style?.level;
      if (level) {
        const title = text.lines(raw).join(" ");
        if (title) out.block([`${"#".repeat(Math.min(level, 6))} ${title}`]);
        return;
      }
      const numId = paragraph.numId ?? style?.numId;
      if (numId !== undefined && numId !== "0") {
        const item = text.lines(raw).join(" ");
        if (!item) return;
        const depth = Math.max(0, Math.min(8, paragraph.ilvl ?? style?.ilvl ?? 0));
        let number = 0;
        if (ordered(numId, depth)) {
          let counts = counters.get(numId);
          if (!counts) counters.set(numId, counts = []);
          counts.length = depth + 1;
          number = counts[depth] = (counts[depth] ?? 0) + 1;
        }
        out.item(depth, number, item);
        return;
      }
      out.block(text.paragraph(raw));
    };

    /** `notes`: the part is footnotes or endnotes; each becomes one "[^id]: text" line. */
    return (source: string, notes?: string) => {
      const open: Paragraph[] = [];
      let skip = 0, capture = false, properties = 0, tableDepth = 0;
      let rows: string[][] = [], row: string[] | undefined, cell: { paragraphs: string[]; span: number } | undefined;
      let note: { id: string; paragraphs: string[] } | undefined, inNote = false;
      const closeParagraph = () => {
        const paragraph = open.pop();
        if (!paragraph) return;
        const raw = paragraph.parts.join("");
        if (inNote) { if (note && raw.trim()) note.paragraphs.push(raw); }
        else if (tableDepth > 0 && cell) { if (raw.trim()) cell.paragraphs.push(raw); }
        else emit(paragraph, raw);
      };
      scan(source, (kind, name, tag) => {
        if (out.full) return true;
        if (skip) { if (kind === 1) skip++; else if (kind === 2) skip--; return; }
        if (kind > 3) { if (capture && open.length) open[open.length - 1].parts.push(kind === 4 ? unescape(tag) : tag); return; }
        const current = open[open.length - 1];
        if (kind === 2) {
          switch (name) {
            case "t": capture = false; break;
            case "p": closeParagraph(); break;
            case "pPr": properties = Math.max(0, properties - 1); break;
            case "tc": if (tableDepth === 1 && cell && row) { row.push(cell.paragraphs.join("\n")); for (let i = 1; i < cell.span; i++) row.push(""); cell = undefined; } break;
            case "tr": if (tableDepth === 1 && row) { rows.push(row); row = undefined; } break;
            case "tbl":
              tableDepth = Math.max(0, tableDepth - 1);
              if (tableDepth === 0 && !inNote) { out.block(text.table(rows)); rows = []; }
              break;
            case "footnote": case "endnote":
              if (note) { const body = text.lines(note.paragraphs.join("\n")).join(" "); if (body) out.block([`${text.escape(`[^${notes}${note.id}]`)}: ${body}`]); }
              note = undefined; inNote = false;
              break;
          }
          return;
        }
        if (WORD_SKIP.has(name)) { if (kind === 1) skip = 1; return; }
        switch (name) {
          case "p": open.push({ parts: [] }); if (kind === 3) closeParagraph(); break;
          case "t": capture = kind === 1; break;
          case "pPr": if (kind === 1) properties++; break;
          case "pStyle": if (properties && current) current.style = attr(tag, "val"); break;
          case "outlineLvl": if (properties && current) current.outline = integer(attr(tag, "val")); break;
          case "numId": if (properties && current) current.numId = attr(tag, "val"); break;
          case "ilvl": if (properties && current) current.ilvl = integer(attr(tag, "val")); break;
          case "tab": case "ptab": if (!properties && current) current.parts.push("\t"); break;
          case "br": case "cr": if (current) current.parts.push("\n"); break;
          case "noBreakHyphen": if (current) current.parts.push("-"); break;
          case "footnoteReference": if (current && !inNote) current.parts.push(`[^${attr(tag, "id") ?? ""}]`); break;
          case "endnoteReference": if (current && !inNote) current.parts.push(`[^e${attr(tag, "id") ?? ""}]`); break;
          case "tbl": if (kind === 1) { tableDepth++; if (tableDepth === 1) rows = []; } break;
          case "tr": if (kind === 1 && tableDepth === 1) row = []; break;
          case "tc": if (kind === 1 && tableDepth === 1) cell = { paragraphs: [], span: 1 }; break;
          case "gridSpan": if (tableDepth === 1 && cell) cell.span = Math.max(1, Math.min(64, integer(attr(tag, "val")) ?? 1)); break;
          case "footnote": case "endnote":
            if (notes !== undefined && kind === 1) {
              inNote = true;
              // Separator lines between text and notes are stored as notes of their own type.
              const type = attr(tag, "type");
              note = type === undefined || type === "normal" ? { id: attr(tag, "id") ?? "", paragraphs: [] } : undefined;
            }
            break;
        }
      });
      // A part cut at the read limit ends inside a paragraph or table: keep what was read.
      while (open.length) closeParagraph();
      if (tableDepth > 0 && !inNote) { if (cell && row) row.push(cell.paragraphs.join("\n")); if (row) rows.push(row); out.block(text.table(rows)); }
    };
  }

  async function docx(zip: ZipArchive, out: DocumentOutput): Promise<OfficeInfo> {
    const main = await mainPart(zip, "word/document.xml", "Word document");
    const rels = await relationships(zip, main);
    const related = (suffix: string, fallback: string) => rels.find((r) => r.type.endsWith(suffix))?.target ?? fallback;
    const styles = await wordStyles(zip, related("/styles", "word/styles.xml"));
    const ordered = await wordNumbering(zip, related("/numbering", "word/numbering.xml"));
    const walk = wordWalker(styles, ordered, out);
    const body = await part(zip, main);
    if (!body) throw fail("The document's content is larger than the read limit; it was not read.", "文档内容超过读取上限，没有读取");
    assertRoot(body.xml, "document", "Word document", "word/document.xml");
    walk(body.xml);
    if (body.truncated) out.block([cutNote()]);
    for (const [suffix, fallback, prefix] of [["/footnotes", "word/footnotes.xml", ""], ["/endnotes", "word/endnotes.xml", "e"]] as const) {
      if (out.full || late()) break;
      const notes = await part(zip, related(suffix, fallback));
      if (notes) walk(notes.xml, prefix);
    }
    // Word stores the page count it last computed; other programs often leave it out.
    const properties = await part(zip, "docProps/app.xml", SMALL_PART);
    const pages = properties && integer(/<(?:[\w.-]+:)?Pages>\s*(\d{1,7})\s*</.exec(properties.xml)?.[1]);
    return { count: pages && pages > 0 ? pages : undefined };
  }

  // ---- Excel ----

  /** 0 a plain number, 1 a date, 2 a time, 3 date and time, 4 a percentage. */
  const formatKind = (id: number, code: string | undefined): number => {
    if (code === undefined) {
      if ((id >= 14 && id <= 17) || (id >= 27 && id <= 31) || (id >= 34 && id <= 36) || (id >= 50 && id <= 54) || id === 57 || id === 58) return 1;
      if ((id >= 18 && id <= 21) || id === 32 || id === 33 || (id >= 45 && id <= 47) || id === 55 || id === 56) return 2;
      return id === 22 ? 3 : id === 9 || id === 10 ? 4 : 0;
    }
    // Elapsed time ([h]:mm) stays a number. Quoted text, escaped characters and [colour]/[locale] parts say nothing.
    if (/\[(?:h+|m+|s+)\]/i.test(code)) return 0;
    const bare = code.replace(/"[^"]*"/g, "").replace(/\\./g, "").replace(/\[[^\]]*\]/g, "").toLowerCase();
    if (bare.includes("general")) return 0;
    const date = /[yd]/.test(bare), time = /[hs]/.test(bare) || /am\/pm|a\/p/.test(bare);
    if (date || time) return (date ? 1 : 0) | (time ? 2 : 0);
    if (bare.includes("m")) return 1;
    return bare.includes("%") ? 4 : 0;
  };
  async function cellFormats(zip: ZipArchive, name: string): Promise<number[]> {
    const styles = await part(zip, name, SMALL_PART);
    const custom = new Map<number, string>(), kinds: number[] = [];
    let inCells = false;
    if (styles) scan(styles.xml, (kind, tag, source) => {
      if (kind === 2) { if (tag === "cellXfs") inCells = false; return; }
      if (kind > 3) return;
      if (tag === "numFmt") { const id = integer(attr(source, "numFmtId")); if (id !== undefined) custom.set(id, attr(source, "formatCode") ?? ""); }
      else if (tag === "cellXfs") inCells = kind === 1;
      else if (tag === "xf" && inCells) { const id = integer(attr(source, "numFmtId")) ?? 0; kinds.push(formatKind(id, custom.get(id))); }
    });
    return kinds;
  }

  const two = (value: number) => String(value).padStart(2, "0");
  /** A serial day number as a date and/or time; undefined when it is not one Excel could show. */
  const serialText = (serial: number, kind: number, date1904: boolean): string | undefined => {
    if (!(serial >= 0) || serial >= 2958466) return undefined;
    let days = Math.floor(serial), seconds = Math.round((serial - days) * 86400);
    if (seconds >= 86400) { days++; seconds = 0; }
    const time = `${two(Math.floor(seconds / 3600))}:${two(Math.floor(seconds % 3600 / 60))}${seconds % 60 ? `:${two(seconds % 60)}` : ""}`;
    if (!(kind & 1) || (days === 0 && !date1904)) return kind & 2 ? time : undefined;
    // 1900 system: day 1 is 1900-01-01, and day 60 is a 29 February 1900 that never existed.
    const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, days < 60 ? 31 : 30);
    const date = new Date(epoch + days * 86400000);
    const day = `${String(date.getUTCFullYear()).padStart(4, "0")}-${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())}`;
    return kind & 2 ? `${day} ${time}` : day;
  };
  /** Excel shows 15 significant digits; the stored text often carries binary noise (0.30000000000000004). */
  const numberText = (raw: string): string => {
    const value = Number(raw);
    return raw.trim() === "" || !Number.isFinite(value) ? raw.trim() : String(parseFloat(value.toPrecision(15)));
  };
  const controlEscapes = (value: string) => value.indexOf("_x") < 0 ? value : value.replace(/_x([0-9A-Fa-f]{4})_/g, (_all, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const columnIndex = (reference: string): number => {
    let column = 0;
    for (let i = 0; i < reference.length; i++) {
      const code = reference.charCodeAt(i) & ~32;
      if (code < 65 || code > 90) break;
      column = column * 26 + code - 64;
    }
    return column - 1;
  };
  const columnName = (index: number): string => {
    let name = "";
    for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name;
    return name;
  };

  /** A cell is its text, or the index of a shared string that is looked up after all sheets are read. */
  type Cell = string | number;
  interface Sheet { name: string; hidden: boolean; rows: Array<{ number: number; cells: Cell[] }>; columns: number; moreRows: number; atLeast: boolean; note?: string }

  async function xlsx(zip: ZipArchive, out: DocumentOutput): Promise<OfficeInfo> {
    const main = await mainPart(zip, "xl/workbook.xml", "Excel workbook");
    const workbook = await part(zip, main, SMALL_PART);
    if (!workbook) throw fail("The workbook's content is larger than the read limit; it was not read.", "工作簿内容超过读取上限，没有读取");
    assertRoot(workbook.xml, "workbook", "Excel workbook", "xl/workbook.xml");
    const listed: Array<{ name: string; id: string; hidden: boolean }> = [];
    let date1904 = false;
    scan(workbook.xml, (kind, tag, source) => {
      if (kind !== 1 && kind !== 3) return;
      if (tag === "sheet") listed.push({ name: attr(source, "name") ?? "", id: prefixed(source, "id") ?? "", hidden: (attr(source, "state") ?? "visible") !== "visible" });
      else if (tag === "workbookPr") date1904 = /^(1|true|on)$/.test(attr(source, "date1904") ?? "");
    });
    const rels = await relationships(zip, main);
    const formats = await cellFormats(zip, rels.find((r) => r.type.endsWith("/styles"))?.target ?? resolveTarget(main, "styles.xml"));

    const needed = new Set<number>();
    let cells = 0, lastNeeded = -1;
    const readSheet = (source: string, truncated: boolean, sheet: Sheet) => {
      let rowNumber = 0, current: Cell[] | undefined, used = false;
      let column = -1, type = "n", style = 0, value: string | undefined, inValue = false, inInline = false, inText = false, phonetic = false;
      const finishCell = () => {
        if (!current || column < 0 || value === undefined) return;
        let shown: Cell;
        if (type === "s") {
          const index = integer(value);
          if (index === undefined || index < 0) return;
          shown = index;
        } else if (type === "inlineStr" || type === "str") shown = controlEscapes(value);
        else if (type === "b") shown = value.trim() === "1" ? "TRUE" : "FALSE";
        else if (type === "e" || type === "d") shown = value.trim();
        else {
          const kind = formats[style] ?? 0, number = Number(value);
          shown = (kind >= 1 && kind <= 3 ? serialText(number, kind, date1904) : undefined)
            ?? (kind === 4 && Number.isFinite(number) && value.trim() !== "" ? `${parseFloat((number * 100).toPrecision(15))}%` : numberText(value));
        }
        if (shown === "") return;
        sheet.columns = Math.max(sheet.columns, column + 1);
        if (column >= limits.sheetColumns) return;
        if (typeof shown === "number") { needed.add(shown); lastNeeded = Math.max(lastNeeded, shown); }
        current[column] = shown;
        used = true;
        cells++;
      };
      const reached = scan(source, (kind, tag, attributes) => {
        if (kind > 3) { if (inValue || (inInline && inText)) value = (value ?? "") + (kind === 4 ? unescape(attributes) : attributes); return; }
        if (kind === 2) {
          switch (tag) {
            case "v": inValue = false; break;
            case "t": inText = false; break;
            case "is": inInline = false; break;
            case "rPh": phonetic = false; break;
            case "c": finishCell(); value = undefined; break;
            case "row":
              if (current && used) sheet.rows.push({ number: rowNumber, cells: current });
              current = undefined;
              if (sheet.rows.length >= limits.sheetRows || cells >= limits.workbookCells) return true;
              break;
            case "sheetData": return true;
          }
          return;
        }
        switch (tag) {
          case "row": rowNumber = integer(attr(attributes, "r")) ?? rowNumber + 1; current = kind === 1 ? [] : undefined; used = false; column = -1; break;
          case "c": {
            const reference = attr(attributes, "r");
            column = reference ? columnIndex(reference) : column + 1;
            type = attr(attributes, "t") ?? "n";
            style = integer(attr(attributes, "s")) ?? 0;
            value = undefined;
            break;
          }
          case "v": inValue = kind === 1; break;
          case "is": inInline = kind === 1; break;
          case "rPh": phonetic = kind === 1; break;
          case "t": inText = kind === 1 && !phonetic; break;
        }
      });
      // Rows after the ones shown are only counted.
      const rest = /<(?:[\w.-]+:)?row[\s>]/g;
      rest.lastIndex = reached;
      while (rest.test(source)) sheet.moreRows++;
      sheet.atLeast = truncated;
    };

    const sheets: Sheet[] = [];
    let unread = 0;
    for (let index = 0; index < listed.length; index++) {
      if (index >= limits.sheets || cells >= limits.workbookCells || late() || zip.left() <= 0) { unread = listed.length - index; break; }
      const entry = listed[index];
      const sheet: Sheet = { name: entry.name, hidden: entry.hidden, rows: [], columns: 0, moreRows: 0, atLeast: false };
      sheets.push(sheet);
      const relation = rels.find((r) => r.id === entry.id);
      if (relation && !relation.type.endsWith("/worksheet")) { sheet.note = say("(not a worksheet: a chart or macro sheet has no cells)", "（不是普通工作表：图表或宏表没有单元格）"); continue; }
      const source = await part(zip, relation?.target ?? resolveTarget(main, `worksheets/sheet${index + 1}.xml`));
      if (!source) { sheet.note = say("(this sheet's content was not found in the file)", "（文件里没有找到这个工作表的内容）"); continue; }
      readSheet(source.xml, source.truncated, sheet);
    }

    // Shared strings: one pass over the table, keeping only the strings the shown cells use.
    const strings = new Map<number, string>();
    if (needed.size) {
      const table = await part(zip, rels.find((r) => r.type.endsWith("/sharedStrings"))?.target ?? resolveTarget(main, "sharedStrings.xml"));
      let index = -1, wanted = false, value = "", inText = false, phonetic = false;
      if (table) scan(table.xml, (kind, tag, source) => {
        if (kind > 3) { if (wanted && inText) value += kind === 4 ? unescape(source) : source; return; }
        if (kind === 2) {
          if (tag === "t") inText = false;
          else if (tag === "rPh") phonetic = false;
          else if (tag === "si") { if (wanted) strings.set(index, controlEscapes(value)); if (index >= lastNeeded) return true; }
          return;
        }
        if (tag === "si") { index++; wanted = needed.has(index); value = ""; if (kind === 3) { if (wanted) strings.set(index, ""); if (index >= lastNeeded) return true; } }
        else if (tag === "rPh") phonetic = kind === 1;
        else if (tag === "t") inText = kind === 1 && !phonetic;
      });
    }

    sheets.forEach((sheet, index) => {
      if (out.full) return;
      const label = text.lines(sheet.name).join(" ") || String(index + 1);
      out.block([`## 工作表 ${index + 1}：${label}${sheet.hidden ? say(" (hidden)", "（隐藏）") : ""}`]);
      if (sheet.note) { out.block([sheet.note]); return; }
      if (!sheet.rows.length) { out.block([say("(empty sheet)", "（空表）")]); return; }
      const columns = Math.min(sheet.columns, limits.sheetColumns);
      const header = [""];
      for (let c = 0; c < columns; c++) header.push(columnName(c));
      const rows = [header];
      for (const row of sheet.rows) {
        const line = [String(row.number)];
        for (let c = 0; c < columns; c++) { const cell = row.cells[c]; line.push(typeof cell === "number" ? strings.get(cell) ?? "" : cell ?? ""); }
        rows.push(line);
      }
      out.block(text.table(rows));
      if (sheet.moreRows) out.block([say(`(${sheet.atLeast ? "at least " : ""}${sheet.moreRows} more rows not shown)`, `（还有${sheet.atLeast ? "至少" : ""} ${sheet.moreRows} 行没有显示）`)]);
      if (sheet.columns > columns) out.block([say(`(${sheet.columns - columns} more columns not shown)`, `（还有 ${sheet.columns - columns} 列没有显示）`)]);
    });
    if (unread) out.block([say(`(${unread} more sheets not shown: the limit for one workbook was reached)`, `（还有 ${unread} 个工作表没有显示：已到读取上限）`)]);
    return { count: listed.length };
  }

  // ---- PowerPoint ----

  interface SlideParagraph { text: string; level: number; bullet?: boolean }
  interface Shape { placeholder?: string; isPlaceholder: boolean; x?: number; y?: number; paragraphs: SlideParagraph[]; tables: string[][][] }
  const SHAPES = new Set(["sp", "grpSp", "graphicFrame", "cxnSp", "pic"]);

  function readShapes(source: string): { shapes: Shape[]; hidden: boolean } {
    const shapes: Shape[] = [];
    let hidden = false, depth = 0, tree = -1, skip = 0, capture = false;
    let shape: Shape | undefined, shapeDepth = 0, paragraph: { parts: string[]; level: number; bullet?: boolean } | undefined;
    let tableDepth = 0, rows: string[][] = [], row: string[] | undefined, cell: string[] | undefined;
    const closeParagraph = () => {
      if (!paragraph || !shape) return;
      const raw = paragraph.parts.join("");
      if (tableDepth > 0 && cell) { if (raw.trim()) cell.push(raw); }
      else if (raw.trim()) shape.paragraphs.push({ text: raw, level: paragraph.level, bullet: paragraph.bullet });
      paragraph = undefined;
    };
    scan(source, (kind, name, tag) => {
      if (skip) { if (kind === 1) skip++; else if (kind === 2) skip--; return; }
      if (kind > 3) { if (capture && paragraph) paragraph.parts.push(kind === 4 ? unescape(tag) : tag); return; }
      // The wrapper around a newer drawing and its fallback: the first choice counts as if it stood there itself.
      if (name === "AlternateContent" || name === "Choice") return;
      if (name === "Fallback") { if (kind === 1) skip = 1; return; }
      if (kind === 2) {
        depth--;
        switch (name) {
          case "t": capture = false; break;
          case "p": closeParagraph(); break;
          case "tc": if (tableDepth === 1 && cell && row) { row.push(cell.join("\n")); cell = undefined; } break;
          case "tr": if (tableDepth === 1 && row) { rows.push(row); row = undefined; } break;
          case "tbl": tableDepth = Math.max(0, tableDepth - 1); if (tableDepth === 0 && shape && rows.length) { shape.tables.push(rows); rows = []; } break;
          case "spTree": if (depth === tree) tree = -1; break;
        }
        if (shape && depth === shapeDepth) { shapes.push(shape); shape = undefined; }
        return;
      }
      const at = depth;
      if (kind === 1) depth++;
      if (name === "sld") { hidden = attr(tag, "show") === "0"; return; }
      if (name === "spTree" && tree < 0 && kind === 1) { tree = at; return; }
      if (!shape) {
        if (tree >= 0 && at === tree + 1 && kind === 1 && SHAPES.has(name)) { shape = { isPlaceholder: false, paragraphs: [], tables: [] }; shapeDepth = at; }
        return;
      }
      switch (name) {
        case "ph": if (!shape.isPlaceholder) { shape.isPlaceholder = true; shape.placeholder = attr(tag, "type"); } break;
        case "off": if (shape.x === undefined) { shape.x = Number(attr(tag, "x")) || 0; shape.y = Number(attr(tag, "y")) || 0; } break;
        case "p": closeParagraph(); if (kind === 1) paragraph = { parts: [], level: 0 }; break;
        case "pPr": if (paragraph) paragraph.level = Math.max(0, Math.min(8, integer(attr(tag, "lvl")) ?? 0)); break;
        case "buNone": if (paragraph) paragraph.bullet = false; break;
        case "buChar": case "buAutoNum": case "buBlip": if (paragraph) paragraph.bullet = true; break;
        case "t": capture = kind === 1; break;
        case "br": if (paragraph) paragraph.parts.push("\n"); break;
        case "tbl": if (kind === 1) { tableDepth++; if (tableDepth === 1) rows = []; } break;
        case "tr": if (kind === 1 && tableDepth === 1) row = []; break;
        case "tc": if (kind === 1 && tableDepth === 1) cell = []; break;
      }
    });
    closeParagraph();
    if (shape) { if (rows.length) shape.tables.push(rows); shapes.push(shape); }
    return { shapes, hidden };
  }

  /** Top to bottom, then left to right, when every shape says where it is; otherwise the order in the file. */
  const readingOrder = (shapes: Shape[]): Shape[] => {
    if (shapes.some((shape) => shape.x === undefined)) return shapes;
    const sorted = shapes.slice().sort((a, b) => a.y! - b.y! || a.x! - b.x!);
    const out: Shape[] = [];
    // Shapes whose tops are within a third of an inch form one row.
    for (let i = 0; i < sorted.length;) {
      let j = i + 1;
      while (j < sorted.length && sorted[j].y! - sorted[i].y! <= 300_000) j++;
      for (const shape of sorted.slice(i, j).sort((a, b) => a.x! - b.x!)) out.push(shape);
      i = j;
    }
    return out;
  };
  const FURNITURE = new Set(["dt", "ftr", "sldNum", "hdr", "sldImg"]);
  const writeShape = (shape: Shape, out: DocumentOutput, bulleted: boolean) => {
    for (const paragraph of shape.paragraphs) {
      if (paragraph.bullet ?? bulleted) { const item = text.lines(paragraph.text).join(" "); if (item) out.item(paragraph.level, 0, item); }
      else out.block(text.paragraph(paragraph.text));
    }
    for (const table of shape.tables) out.block(text.table(table));
  };

  async function pptx(zip: ZipArchive, out: DocumentOutput): Promise<OfficeInfo> {
    const main = await mainPart(zip, "ppt/presentation.xml", "PowerPoint presentation");
    const presentation = await part(zip, main, SMALL_PART);
    if (presentation) assertRoot(presentation.xml, "presentation", "PowerPoint presentation", "ppt/presentation.xml");
    const rels = await relationships(zip, main);
    let slides: string[] = [];
    if (presentation) scan(presentation.xml, (kind, tag, source) => {
      if ((kind === 1 || kind === 3) && tag === "sldId") {
        const target = rels.find((r) => r.id === prefixed(source, "id"))?.target;
        if (target) slides.push(target);
      }
    });
    if (!slides.length) {
      // No usable list of slides: the slide parts in the archive, by number.
      const number = (name: string) => Number(/slide(\d+)\.xml$/i.exec(name)?.[1] ?? 0);
      slides = zip.names.filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name)).sort((a, b) => number(a) - number(b));
    }
    let shown = 0;
    for (; shown < slides.length && shown < limits.slides; shown++) {
      if (out.full || late() || zip.left() <= 0) break;
      const slide = await part(zip, slides[shown]);
      const { shapes, hidden } = slide ? readShapes(slide.xml) : { shapes: [], hidden: false };
      out.block([`## 第 ${shown + 1} 页${hidden ? say(" (hidden)", "（隐藏）") : ""}`]);
      const content = shapes.filter((shape) => !FURNITURE.has(shape.placeholder ?? "") && (shape.paragraphs.length || shape.tables.length));
      const isTitle = (shape: Shape) => shape.placeholder === "title" || shape.placeholder === "ctrTitle";
      for (const shape of content.filter(isTitle)) {
        const title = text.lines(shape.paragraphs.map((p) => p.text).join("\n")).join(" ");
        if (title) out.block([`### ${title}`]);
      }
      for (const shape of readingOrder(content.filter((s) => !isTitle(s)))) {
        writeShape(shape, out, shape.isPlaceholder && (shape.placeholder === undefined || shape.placeholder === "body" || shape.placeholder === "obj"));
      }
      if (!content.length) out.block([say("(no text on this slide)", "（这一页没有文字）")]);
      else if (slide?.truncated) out.block([cutNote()]);
      const notesPart = (await relationships(zip, slides[shown])).find((r) => r.type.endsWith("/notesSlide"))?.target;
      const notes = notesPart ? await part(zip, notesPart) : undefined;
      const noteShapes = notes ? readShapes(notes.xml).shapes.filter((shape) => shape.placeholder === "body" && shape.paragraphs.length) : [];
      if (noteShapes.length) {
        out.block(["### 备注"]);
        for (const shape of noteShapes) writeShape(shape, out, false);
      }
    }
    if (shown < slides.length && !out.full) {
      out.block([shown >= limits.slides
        ? say(`(${slides.length - shown} more slides not shown)`, `（还有 ${slides.length - shown} 页没有显示）`)
        : `${stoppedNote()} ${say(`(${slides.length - shown} more slides)`, `（还有 ${slides.length - shown} 页）`)}`]);
    }
    return { count: slides.length };
  }

  return { docx, xlsx, pptx };
}
