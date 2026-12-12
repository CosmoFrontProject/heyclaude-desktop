// File preview in the side pane: which files get a rendered view, and the CSV table and JSON tree. Images, PDF and
// HTML come from the main process's preview protocol (main/file-preview.ts); Markdown uses the reply renderer, and
// so do Word, Excel and PowerPoint files, whose text the main process extracts (main/document-preview.ts).
import { useState, type ReactNode } from "react";
import type { DocumentPreview } from "../../shared/types";

export type FileFormat = "image" | "pdf" | "html" | "markdown" | "csv" | "tsv" | "json" | "document" | "text";

const FORMATS: Record<string, FileFormat> = {
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", bmp: "image", ico: "image", svg: "image",
  pdf: "pdf", html: "html", htm: "html", md: "markdown", markdown: "markdown", mdx: "markdown",
  csv: "csv", tsv: "tsv", json: "json", jsonc: "text", geojson: "json", ipynb: "text",
  docx: "document", xlsx: "document", pptx: "document",
};
export function formatForPath(path: string): FileFormat {
  const extension = /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
  return Object.hasOwn(FORMATS, extension) ? FORMATS[extension] : "text";
}
/** Formats with both a rendered view and the source (the others are only one of the two). */
export const hasSource = (format: FileFormat) => format === "html" || format === "markdown" || format === "csv" || format === "tsv" || format === "json";
/** Formats shown through the preview protocol rather than as text. */
export const viaProtocol = (format: FileFormat) => format === "image" || format === "pdf" || format === "html";
/** Office files: neither the file's bytes nor its source are shown, only the text extracted from it. */
export const viaExtraction = (format: FileFormat) => format === "document";

/** The line above an Office file's text: what it is, and that only its text is shown. */
export function documentNote(preview: Pick<DocumentPreview, "kind" | "count">): string {
  if (preview.kind === "xlsx") return `Excel 表格${preview.count ? `，共 ${preview.count} 个工作表` : ""}：只显示单元格的内容`;
  if (preview.kind === "pptx") return `PowerPoint 幻灯片${preview.count ? `，共 ${preview.count} 页` : ""}：只显示文字和备注`;
  return "Word 文档：只显示文字和表格";
}

/** Rows and columns shown at most; the rest is counted, not drawn. */
export const MAX_CSV_ROWS = 2000;
export const MAX_CSV_COLUMNS = 100;

/** RFC 4180 fields: quoted fields may hold the delimiter, newlines and doubled quotes. */
export function parseDelimited(text: string, delimiter: string, maxRows = MAX_CSV_ROWS + 1): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  for (let i = 0; i < text.length && rows.length < maxRows; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === delimiter) { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if ((field || row.length) && rows.length < maxRows) { row.push(field); rows.push(row); }
  return rows;
}

export function CsvTable({ text, delimiter, truncated }: { text: string; delimiter: string; truncated: boolean }) {
  const rows = parseDelimited(text, delimiter);
  if (!rows.length) return <div className="pane-empty">文件是空的</div>;
  const more = rows.length > MAX_CSV_ROWS;
  const shown = rows.slice(0, MAX_CSV_ROWS);
  const columns = Math.min(MAX_CSV_COLUMNS, Math.max(...shown.map((r) => r.length)));
  const [head, ...body] = shown;
  return <div className="file-preview-table" data-testid="csv-preview">
    <table><thead><tr>{Array.from({ length: columns }, (_, c) => <th key={c}>{head[c] ?? ""}</th>)}</tr></thead>
      <tbody>{body.map((r, i) => <tr key={i}>{Array.from({ length: columns }, (_, c) => <td key={c}>{r[c] ?? ""}</td>)}</tr>)}</tbody></table>
    {(more || truncated) && <div className="file-truncated">只显示前 {MAX_CSV_ROWS} 行{truncated ? "（文件较大，只读了开头）" : ""}</div>}
  </div>;
}

/** Nodes drawn at most in a JSON tree; deeper or later ones are summarised. */
export const MAX_JSON_NODES = 5000;

export function JsonTree({ text, truncated }: { text: string; truncated: boolean }) {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch (error) { return <div className="error-msg">{truncated ? "文件较大，只读了开头，无法按 JSON 解析；请看源码。" : `不是有效的 JSON：${(error as Error).message}`}</div>; }
  const budget = { left: MAX_JSON_NODES };
  return <div className="file-preview-json" data-testid="json-preview">{node(value, undefined, 0, budget, "root")}
    {budget.left <= 0 && <div className="file-truncated">内容较多，只显示了前 {MAX_JSON_NODES} 项</div>}</div>;
}

function node(value: unknown, key: string | undefined, depth: number, budget: { left: number }, id: string): ReactNode {
  budget.left--;
  const label = key !== undefined ? <span className="json-key">{JSON.stringify(key)}: </span> : null;
  if (value === null || typeof value !== "object") {
    const kind = value === null ? "null" : typeof value;
    return <div className="json-leaf" key={id}>{label}<span className={`json-${kind}`}>{JSON.stringify(value)}</span></div>;
  }
  const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v] as const) : Object.entries(value as Record<string, unknown>);
  const summary = Array.isArray(value) ? `[ ${entries.length} 项 ]` : `{ ${entries.length} 个键 }`;
  return <JsonBranch key={id} label={label} summary={summary} open={depth < 2}>
    {entries.map(([k, v]) => budget.left > 0 ? node(v, Array.isArray(value) ? undefined : k, depth + 1, budget, k) : null)}
  </JsonBranch>;
}

function JsonBranch({ label, summary, open, children }: { label: ReactNode; summary: string; open: boolean; children: ReactNode }) {
  const [expanded, setExpanded] = useState(open);
  return <div className="json-branch">
    <button className="json-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "▾" : "▸"} {label}<span className="json-summary">{summary}</span></button>
    {expanded && <div className="json-children">{children}</div>}
  </div>;
}
