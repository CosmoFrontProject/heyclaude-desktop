// Text helpers of the document worker: the output collector, Markdown tables and escaping.
// Self-contained (no imports at run time): the function's source is the worker's code, see ../documents.ts.

export interface TextOptions {
  /** Rendered as Markdown in the desktop preview: document text is escaped so that it stays literal. */
  preview: boolean;
  /** Notes and errors in Chinese (the preview) instead of English (read_file). */
  zh: boolean;
  maxChars: number;
  maxLineChars: number;
  rowChars: number;
  cellChars: number;
  columns: number;
}

export interface DocumentOutput {
  /** One block (paragraph, heading, table); a blank line separates it from the block before. */
  block(lines: string[]): void;
  /** A list item at a nesting level; consecutive items stay together. `number` > 0 makes it "N." instead of "-". */
  item(level: number, number: number, text: string): void;
  /** True once the text limit is reached: extractors stop reading. */
  readonly full: boolean;
  text(): string;
}

export type TextTools = ReturnType<typeof createTextTools>;

export function createTextTools(options: TextOptions) {
  const say = (en: string, zh: string) => options.zh ? zh : en;
  /** A refusal with a reason the reader can act on (other errors are reported as "could not be read"). */
  const fail = (en: string, zh: string) => Object.assign(new Error(say(en, zh)), { expected: true });

  /** Line ends normalised; control characters a document may carry are dropped. */
  const clean = (text: string) => text
    .replace(/\r\n?|[\u000B\u2028\u2029]/g, "\n")
    .replace(/[\u0000-\u0008\u000C\u000E-\u001F\u007F\uFEFF]/g, "");

  /** Preview only: characters Markdown would interpret are escaped, so document text never becomes markup. */
  const escape = (text: string) => options.preview ? text.replace(/[\\`*_\[\]<>|~#&]/g, "\\$&") : text;
  const lead = (line: string) => options.preview ? line.replace(/^([-+=])/, "\\$1").replace(/^(\d{1,9})([.)])/, "$1\\$2") : line;

  /** The non-empty lines of one run of document text, trimmed (and escaped for the preview). */
  const lines = (raw: string): string[] => {
    const out: string[] = [];
    for (const line of clean(raw).split("\n")) {
      const trimmed = line.trim();
      if (trimmed) out.push(lead(escape(trimmed)));
    }
    return out;
  };

  /** A paragraph keeps its line breaks: as lines for read_file, as hard breaks in the preview. */
  const paragraph = (raw: string): string[] => {
    const all = lines(raw);
    return options.preview ? all.map((line, index) => index < all.length - 1 ? line + "\\" : line) : all;
  };

  const cell = (raw: string): string => {
    const parts = lines(raw.length > options.cellChars ? raw.slice(0, options.cellChars) + "…" : raw);
    const joined = parts.join(options.preview ? " ↵ " : "<br>");
    return options.preview ? joined : joined.replace(/\|/g, "\\|");
  };

  /**
   * A Markdown table; the first row is the header. Columns beyond the limit are dropped, and a row longer than the
   * row budget has its longest cells shortened (each ends with "…"); both are said in a line after the table.
   */
  const table = (rows: string[][]): string[] => {
    let width = 0;
    for (const row of rows) width = Math.max(width, row.length);
    if (!width) return [];
    const columns = Math.min(width, options.columns);
    let shortened = false, written = 0;
    const out: string[] = [];
    rows.forEach((row, index) => {
      // Rows that could not fit in the output any more are not formatted (the collector says where the text was cut).
      if (written > options.maxChars) return;
      const cells: string[] = [];
      for (let c = 0; c < columns; c++) cells.push(cell(row[c] ?? ""));
      let total = 0;
      for (const value of cells) total += value.length + 3;
      if (total > options.rowChars) {
        const share = Math.max(40, Math.floor(options.rowChars / columns) - 3);
        for (let c = 0; c < columns; c++) if (cells[c].length > share) { cells[c] = cells[c].slice(0, share - 1).replace(/\\$/, "") + "…"; shortened = true; }
      }
      out.push(`| ${cells.join(" | ")} |`);
      written += out[out.length - 1].length + 1;
      if (index === 0) out.push(`|${" --- |".repeat(columns)}`);
    });
    if (width > columns) out.push("", say(`(${width - columns} more columns not shown)`, `（还有 ${width - columns} 列没有显示）`));
    if (shortened) out.push("", say("(long cells were shortened; they end with …)", "（较长的单元格只显示了开头，以 … 结尾）"));
    return out;
  };

  /** read_file pages by lines: a longer line is continued on the next ones (table rows are bounded by the row budget). */
  const wrap = (line: string): string[] => {
    if (options.preview || line.length <= options.maxLineChars || line.startsWith("|")) return [line];
    const out: string[] = [];
    let rest = line;
    while (rest.length > options.maxLineChars) {
      let cut = rest.lastIndexOf(" ", options.maxLineChars);
      if (cut < options.maxLineChars - 400) cut = options.maxLineChars;
      // Never between the two halves of a surrogate pair.
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut--;
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut).replace(/^ +/, "");
    }
    if (rest) out.push(rest);
    return out;
  };

  const output = (): DocumentOutput => {
    const kept: string[] = [];
    let chars = 0, full = false, listLevel = -1;
    const push = (line: string) => {
      for (const piece of wrap(line)) {
        if (full) return;
        if (chars + piece.length + 1 > options.maxChars) { full = true; return; }
        kept.push(piece);
        chars += piece.length + 1;
      }
    };
    const gap = () => { if (kept.length && kept[kept.length - 1] !== "") push(""); };
    return {
      block(block) {
        if (!block.length || full) return;
        gap();
        listLevel = -1;
        for (const line of block) push(line);
      },
      item(level, number, text) {
        if (full) return;
        // A level deeper than one step below the item before it would read as a code block.
        const depth = listLevel < 0 ? 0 : Math.max(0, Math.min(level, listLevel + 1));
        if (listLevel < 0) gap();
        listLevel = depth;
        push(`${"    ".repeat(depth)}${number > 0 ? `${number}.` : "-"} ${text}`);
      },
      get full() { return full; },
      text() {
        const lines = kept.slice();
        while (lines.length && lines[lines.length - 1] === "") lines.pop();
        if (full) lines.push("", say(
          `[The extracted text is cut here: the limit is ${options.maxChars} characters. The rest of the document is not shown.]`,
          "（内容较多，后面的没有显示）"));
        return lines.join("\n");
      },
    };
  };

  return { say, fail, clean, escape, lines, paragraph, table, output };
}
