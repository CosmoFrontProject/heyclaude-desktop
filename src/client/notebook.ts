import { randomUUID } from "node:crypto";

type CellType = "code" | "markdown" | "raw";
type Cell = Record<string, unknown> & { cell_type: CellType; source: string | string[]; id?: string };
type Notebook = Record<string, unknown> & { nbformat: number; cells: Cell[] };

export interface NotebookEdit {
  cell_id?: string;
  cell_index?: number;
  new_source?: string;
  cell_type?: CellType;
  edit_mode: "replace" | "insert" | "delete";
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isSource = (value: unknown): value is string | string[] => typeof value === "string" || (Array.isArray(value) && value.every((line) => typeof line === "string"));
const cellTypes = new Set(["code", "markdown", "raw"]);
const sourceText = (source: string | string[]) => typeof source === "string" ? source : source.join("");
const sourceLines = (source: string) => source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const short = (value: string, limit = 500) => value.length <= limit ? value : value.slice(0, limit) + "…";

function parseNotebook(raw: string): Notebook {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("Invalid notebook JSON."); }
  if (!isRecord(value) || value.nbformat !== 4 || !Array.isArray(value.cells)) throw new Error("Expected an nbformat 4 notebook with a cells array.");
  for (const [index, cell] of value.cells.entries()) {
    if (!isRecord(cell) || !cellTypes.has(String(cell.cell_type)) || !isSource(cell.source)
      || (cell.id !== undefined && typeof cell.id !== "string")) throw new Error(`Invalid notebook cell at index ${index}.`);
  }
  return value as Notebook;
}

function outputSummary(output: unknown): string {
  if (!isRecord(output)) return "(unsupported output)";
  if (output.output_type === "stream" && isSource(output.text)) return `${String(output.name ?? "stream")}: ${short(sourceText(output.text))}`;
  if (output.output_type === "error") return short(`${String(output.ename ?? "Error")}: ${String(output.evalue ?? "")}`);
  if (isRecord(output.data)) {
    const text = output.data["text/plain"];
    if (isSource(text)) return short(sourceText(text));
    return `(rich output: ${Object.keys(output.data).map((key) => short(key, 80)).slice(0, 8).join(", ") || "empty"})`;
  }
  return `(${short(String(output.output_type ?? "unsupported"), 80)} output)`;
}

export function formatNotebook(raw: string): string {
  const notebook = parseNotebook(raw);
  if (!notebook.cells.length) return "Notebook (nbformat 4): no cells.";
  return notebook.cells.map((cell, index) => {
    const header = `Cell ${index} | id=${cell.id === undefined ? "(none)" : JSON.stringify(cell.id)} | ${cell.cell_type}`;
    const outputs = Array.isArray(cell.outputs) ? cell.outputs : [];
    const summary = outputs.slice(0, 3).map(outputSummary).join("\n");
    const tail = outputs.length > 3 ? `\n…[${outputs.length - 3} more outputs]` : "";
    return `${header}\n${sourceText(cell.source)}${cell.cell_type === "code" ? `\nOutputs: ${summary || "(none)"}${tail}` : ""}`;
  }).join("\n\n");
}

function cellIndex(notebook: Notebook, input: NotebookEdit): number {
  const { cell_id: id, cell_index: index, edit_mode: mode } = input;
  if (index !== undefined && (!Number.isInteger(index) || index < 0 || index > notebook.cells.length
    || (mode !== "insert" && index === notebook.cells.length))) throw new Error("cell_index is out of range; use a 0-based integer.");
  if (id !== undefined) {
    if (typeof id !== "string" || !id) throw new Error("cell_id must be a non-empty string.");
    const matches = notebook.cells.flatMap((cell, n) => cell.id === id ? [n] : []);
    if (matches.length !== 1) throw new Error(matches.length ? `cell_id ${JSON.stringify(id)} is ambiguous.` : `cell_id ${JSON.stringify(id)} was not found.`);
    if (index !== undefined && index !== matches[0]) throw new Error("cell_id and cell_index refer to different cells.");
    return matches[0];
  }
  if (index !== undefined) return index;
  if (mode === "insert") return notebook.cells.length;
  throw new Error("Specify cell_id or cell_index for replace/delete.");
}

export function editNotebook(raw: string, input: NotebookEdit): { content: string; before: string; after: string; label: string } {
  const notebook = parseNotebook(raw);
  if (!isRecord(input) || !["replace", "insert", "delete"].includes(input.edit_mode)) throw new Error("edit_mode must be replace, insert or delete.");
  if ((input.edit_mode !== "delete" || input.new_source !== undefined) && typeof input.new_source !== "string") throw new Error("new_source must be a string.");
  if (input.cell_type !== undefined && !cellTypes.has(input.cell_type)) throw new Error("cell_type must be code, markdown or raw.");
  const index = cellIndex(notebook, input);
  const original = input.edit_mode === "insert" ? undefined : notebook.cells[index];
  const before = original ? sourceText(original.source) : "";
  const after = input.edit_mode === "delete" ? "" : input.new_source!;
  let changed: Cell | undefined;
  if (input.edit_mode !== "delete") {
    // Issue #72 E: cell IDs exist from nbformat 4.5; an older notebook gets no `id` in a new cell.
    const withId = typeof notebook.nbformat_minor === "number" && notebook.nbformat_minor >= 5;
    changed = original ?? { cell_type: "code", source: [], metadata: {}, ...(withId ? { id: randomUUID() } : {}) };
    changed.cell_type = input.cell_type ?? changed.cell_type;
    changed.source = typeof changed.source === "string" ? after : sourceLines(after);
    if (changed.cell_type === "code") {
      changed.outputs = [];
      changed.execution_count = null;
    } else {
      delete changed.outputs;
      delete changed.execution_count;
    }
  }
  const content = spliceCells(raw, index, input.edit_mode, changed);
  return { content, before, after, label: `Cell ${index}${(changed ?? original)?.id ? ` (${(changed ?? original)!.id})` : ""}` };
}

/**
 * Issue #72 E: only the edited cell's JSON text changes. Re-serializing the whole notebook rewrote untouched cells:
 * integers above 2^53 in outputs came back wrong, `1.0` became `1`, escaped non-ASCII characters were expanded.
 */
function spliceCells(raw: string, index: number, mode: NotebookEdit["edit_mode"], cell: Cell | undefined): string {
  const { open, close, cells } = cellSpans(raw);
  const pretty = raw.includes("\n");
  const unit = pretty ? raw.match(/\n([\t ]+)"/)?.[1] ?? " " : undefined;
  // The whitespace that starts the line holding `at`.
  const lineIndent = (at: number) => /^[\t ]*/.exec(raw.slice(raw.lastIndexOf("\n", at - 1) + 1))![0];
  const closeIndent = lineIndent(close);
  const indent = cells.length ? lineIndent(cells[Math.min(index, cells.length - 1)][0]) : closeIndent + (unit ?? "");
  const text = cell ? JSON.stringify(cell, null, unit).split("\n").join(`\n${indent}`) : "";
  const separator = pretty ? `,\n${indent}` : ",";
  if (mode === "replace") return raw.slice(0, cells[index][0]) + text + raw.slice(cells[index][1]);
  if (mode === "delete") {
    if (cells.length === 1) return raw.slice(0, open + 1) + raw.slice(close);
    return index < cells.length - 1 ? raw.slice(0, cells[index][0]) + raw.slice(cells[index + 1][0])
      : raw.slice(0, cells[index - 1][1]) + raw.slice(cells[index][1]);
  }
  if (!cells.length) return raw.slice(0, open + 1) + (pretty ? `\n${indent}${text}\n${closeIndent}` : text) + raw.slice(close);
  if (index < cells.length) return raw.slice(0, cells[index][0]) + text + separator + raw.slice(cells[index][0]);
  const last = cells[cells.length - 1][1];
  return raw.slice(0, last) + separator + text + raw.slice(last);
}

/** Where the top-level `cells` array opens and closes, and the [start, end) text span of each element. */
function cellSpans(raw: string): { open: number; close: number; cells: Array<[number, number]> } {
  let i = 0;
  const fail = (): never => { throw new Error("Invalid notebook JSON."); };
  const space = () => { while (i < raw.length && /\s/.test(raw[i])) i++; };
  const string = () => {
    if (raw[i] !== '"') fail();
    for (i++; i < raw.length && raw[i] !== '"'; i++) if (raw[i] === "\\") i++;
    if (i >= raw.length) fail();
    i++;
  };
  const value = (): void => {
    space();
    const c = raw[i];
    if (c === '"') { string(); return; }
    if (c === "{" || c === "[") {
      const end = c === "{" ? "}" : "]";
      i++; space();
      if (raw[i] === end) { i++; return; }
      for (;;) {
        if (c === "{") { space(); string(); space(); if (raw[i++] !== ":") fail(); }
        value(); space();
        if (raw[i] === ",") { i++; continue; }
        if (raw[i] === end) { i++; return; }
        fail();
      }
    }
    const start = i;
    while (i < raw.length && !/[\s,\]}]/.test(raw[i])) i++;
    if (i === start) fail();
  };
  let found: { open: number; close: number; cells: Array<[number, number]> } | undefined;
  space();
  if (raw[i++] !== "{") fail();
  space();
  if (raw[i] !== "}") for (;;) {
    space();
    const keyStart = i;
    string();
    const key = JSON.parse(raw.slice(keyStart, i));
    space();
    if (raw[i++] !== ":") fail();
    space();
    if (key === "cells" && raw[i] === "[") {
      const open = i, cells: Array<[number, number]> = [];
      i++; space();
      if (raw[i] !== "]") for (;;) {
        space();
        const start = i;
        value();
        cells.push([start, i]);
        space();
        if (raw[i] === ",") { i++; continue; }
        if (raw[i] === "]") break;
        fail();
      }
      found = { open, close: i, cells };
      i++;
    } else value();
    space();
    if (raw[i] === ",") { i++; continue; }
    if (raw[i] === "}") break;
    fail();
  }
  return found ?? fail();
}
