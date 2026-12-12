import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { editNotebook, formatNotebook, type NotebookEdit } from "../src/client/notebook.js";
import { Workspace } from "../src/client/tools.js";

const notebook = {
  nbformat: 4, nbformat_minor: 5,
  metadata: { kernelspec: { name: "python3", display_name: "Python 3" }, custom: { keep: [1, 2] } },
  vendor: { keep: true },
  cells: [
    { cell_type: "markdown", id: "intro", source: ["# Notebook\n", "Introduction"], metadata: { tags: ["title"] }, attachments: { image: { "image/png": "base64" } } },
    { cell_type: "code", id: "first", source: ["x = 1\n", "print(x)\n"], metadata: { tags: ["example"] }, execution_count: 7, outputs: [{ output_type: "stream", name: "stdout", text: ["1\n"] }], vendor: "keep" },
    { cell_type: "code", id: "second", source: "x + 1", metadata: {}, execution_count: 8, outputs: [{ output_type: "execute_result", data: { "text/plain": ["2"], "image/png": "DO_NOT_PRINT_BASE64" }, metadata: {}, execution_count: 8 }] },
  ],
};
const raw = JSON.stringify(notebook, null, 2) + "\n";
const replace: NotebookEdit = { cell_id: "first", new_source: "x = 9\nprint(x)\n", edit_mode: "replace" };

test("notebook replacement preserves metadata, IDs and every untouched cell, and clears only edited code outputs", () => {
  const edit = editNotebook(raw, replace);
  const changed = JSON.parse(edit.content);
  assert.deepEqual(changed.metadata, notebook.metadata);
  assert.deepEqual(changed.vendor, notebook.vendor);
  assert.deepEqual(changed.cells[0], notebook.cells[0]);
  assert.deepEqual(changed.cells[2], notebook.cells[2]);
  assert.deepEqual(changed.cells[1], { ...notebook.cells[1], source: ["x = 9\n", "print(x)\n"], outputs: [], execution_count: null });
  assert.equal(edit.before, "x = 1\nprint(x)\n");
  assert.equal(edit.after, replace.new_source);
  assert.equal(edit.label, "Cell 1 (first)");
  assert.match(edit.content, /^\{\n  "nbformat"/);
  assert.ok(edit.content.endsWith("\n"));
  assert.deepEqual(JSON.parse(raw), notebook);
});

test("notebook insertion and deletion round-trip without changing existing cells", () => {
  for (const locator of [{ cell_index: 0 }, { cell_id: "second" }, {}]) {
    const inserted = editNotebook(raw, { ...locator, edit_mode: "insert", cell_type: "markdown", new_source: "New text\n" });
    const parsed = JSON.parse(inserted.content);
    const index = "cell_index" in locator ? 0 : "cell_id" in locator ? 2 : 3;
    const cell = parsed.cells[index];
    assert.match(cell.id, /^[A-Za-z0-9_-]{1,64}$/);
    assert.deepEqual(cell.source, ["New text\n"]);
    assert.deepEqual(cell.metadata, {});
    assert.equal(cell.cell_type, "markdown");
    assert.equal(cell.outputs, undefined);
    assert.equal(inserted.before, "");
    assert.equal(inserted.after, "New text\n");
    const deleted = editNotebook(inserted.content, { cell_id: cell.id, edit_mode: "delete" });
    assert.deepEqual(JSON.parse(deleted.content), notebook);
    assert.equal(deleted.before, "New text\n");
    assert.equal(deleted.after, "");
  }
});

test("notebook default code insertion, empty cells and source representation are supported", () => {
  const inserted = JSON.parse(editNotebook(raw, { cell_index: 3, edit_mode: "insert", new_source: "" }).content);
  assert.deepEqual(inserted.cells[3].source, []);
  assert.deepEqual(inserted.cells[3].outputs, []);
  assert.equal(inserted.cells[3].execution_count, null);
  const changed = JSON.parse(editNotebook(raw, { cell_id: "second", cell_index: 2, edit_mode: "replace", new_source: "a\r\n\r\nb" }).content);
  assert.equal(changed.cells[2].source, "a\r\n\r\nb");
  const lines = JSON.parse(editNotebook(raw, { ...replace, new_source: "\n\nx\r\n\ny" }).content).cells[1].source;
  assert.equal(lines.join(""), "\n\nx\r\n\ny");
  assert.match(formatNotebook('{"nbformat":4,"cells":[]}'), /no cells/);
});

test("notebook cell type changes clear stale execution state and preserve custom cell data", () => {
  const markdown = JSON.parse(editNotebook(raw, { ...replace, cell_type: "markdown", new_source: "Text" }).content).cells[1];
  assert.deepEqual(markdown, { cell_type: "markdown", id: "first", source: ["Text"], metadata: { tags: ["example"] }, vendor: "keep" });
  const code = JSON.parse(editNotebook(raw, { cell_id: "intro", edit_mode: "replace", cell_type: "code", new_source: "1 + 1" }).content).cells[0];
  assert.equal(code.cell_type, "code");
  assert.deepEqual(code.outputs, []);
  assert.equal(code.execution_count, null);
  assert.deepEqual(code.metadata, notebook.cells[0].metadata);
  assert.deepEqual(code.attachments, notebook.cells[0].attachments);
  const changedRaw = JSON.parse(editNotebook(raw, { ...replace, cell_type: "raw", new_source: "plain" }).content).cells[1];
  assert.equal(changedRaw.cell_type, "raw");
  assert.equal(changedRaw.outputs, undefined);
});

test("notebook listing includes source, IDs, cell indices and bounded output summaries", () => {
  const text = formatNotebook(raw);
  assert.match(text, /Cell 0 \| id="intro" \| markdown\n# Notebook\nIntroduction/);
  assert.match(text, /Cell 1 \| id="first" \| code\nx = 1\nprint\(x\)\n\nOutputs: stdout: 1/);
  assert.match(text, /Cell 2 \| id="second" \| code\nx \+ 1\nOutputs: 2/);
  assert.doesNotMatch(text, /DO_NOT_PRINT_BASE64|kernelspec/);
  const outputs = [
    { output_type: "display_data", data: { "image/png": "x".repeat(100_000) } },
    { output_type: "error", ename: "TypeError", evalue: "x".repeat(100_000), traceback: ["ignored"] },
    { output_type: "stream", text: "x".repeat(100_000) },
    { output_type: "stream", text: "hidden fourth output" },
  ];
  const large = formatNotebook(JSON.stringify({ nbformat: 4, cells: [{ cell_type: "code", source: [], outputs }] }));
  assert.match(large, /id=\(none\)/);
  assert.match(large, /rich output: image\/png/);
  assert.match(large, /TypeError:/);
  assert.match(large, /1 more outputs/);
  assert.ok(large.length < 2000);
  assert.doesNotMatch(large, /hidden fourth output/);
});

test("notebook rejects malformed JSON, old versions and malformed cell sources", () => {
  for (const bad of ["{", "null", "[]", '{"nbformat":3,"cells":[]}', '{"nbformat":4,"cells":{}}',
    '{"nbformat":4,"cells":[null]}', '{"nbformat":4,"cells":[{"cell_type":"code","source":[1]}]}',
    '{"nbformat":4,"cells":[{"cell_type":"other","source":""}]}']) {
    assert.throws(() => formatNotebook(bad), /notebook|nbformat/);
    assert.throws(() => editNotebook(bad, replace), /notebook|nbformat/);
  }
});

test("notebook rejects missing, mismatched, ambiguous and out-of-range cell selectors", () => {
  const invalid = [{ cell_index: -1 }, { cell_index: 1.5 }, { cell_index: 3 }, { cell_index: NaN },
    { cell_index: "1" }, { cell_id: "missing" }, { cell_id: "" }, { cell_id: 1 },
    { cell_id: "first", cell_index: 0 }, {}];
  for (const selector of invalid) assert.throws(() => editNotebook(raw, { new_source: "new", edit_mode: "replace", ...selector } as NotebookEdit));
  const duplicate = structuredClone(notebook);
  duplicate.cells[2].id = "first";
  assert.throws(() => editNotebook(JSON.stringify(duplicate), replace), /ambiguous/);
  assert.throws(() => editNotebook(raw, { edit_mode: "insert", cell_index: 4, new_source: "x" }), /out of range/);
  assert.throws(() => editNotebook(raw, { ...replace, edit_mode: "append" } as unknown as NotebookEdit), /edit_mode/);
  assert.throws(() => editNotebook(raw, { ...replace, cell_type: "other" } as unknown as NotebookEdit), /cell_type/);
  assert.throws(() => editNotebook(raw, { ...replace, new_source: undefined }), /new_source/);
  assert.throws(() => editNotebook(raw, null as unknown as NotebookEdit), /edit_mode/);
});

test("Workspace reads notebook cells or raw JSON and persists notebook edits", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "hc-notebook-"));
  const workspace = new Workspace(root);
  try {
    writeFileSync(path.join(root, "demo.ipynb"), raw);
    const listing = await workspace.run("read_file", { path: "demo.ipynb" });
    assert.equal(listing.isError, undefined);
    assert.match(listing.text, /Cell 0 \| id="intro" \| markdown/);
    assert.doesNotMatch(listing.text, /"nbformat"/);
    const json = await workspace.run("read_file", { path: "demo.ipynb", raw: true });
    assert.match(json.text, /"nbformat": 4/);
    assert.doesNotMatch(json.text, /Cell 0/);
    const edited = await workspace.run("notebook_edit", { path: "demo.ipynb", ...replace });
    assert.equal(edited.isError, undefined);
    assert.match(edited.text, /demo.ipynb.*Cell 1/);
    const parsed = JSON.parse(readFileSync(path.join(root, "demo.ipynb"), "utf8"));
    assert.deepEqual(parsed.cells[1].source, ["x = 9\n", "print(x)\n"]);
    assert.deepEqual(parsed.cells[1].outputs, []);
    assert.deepEqual(parsed.cells[2], notebook.cells[2]);
    const inserted = await workspace.run("notebook_edit", { path: "demo.ipynb", edit_mode: "insert", cell_index: 0, new_source: "inserted" });
    assert.equal(inserted.isError, undefined);
    const removed = await workspace.run("notebook_edit", { path: "demo.ipynb", edit_mode: "delete", cell_index: 0 });
    assert.equal(removed.isError, undefined);
    assert.deepEqual(JSON.parse(readFileSync(path.join(root, "demo.ipynb"), "utf8")), parsed);
  } finally { await workspace.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("Workspace notebook reads and edits reject escaped paths, symlinks and invalid files without modifying bytes", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "hc-notebook-"));
  const outside = mkdtempSync(path.join(os.tmpdir(), "hc-notebook-out-"));
  const workspace = new Workspace(root);
  try {
    writeFileSync(path.join(outside, "outside.ipynb"), raw);
    symlinkSync(path.join(outside, "outside.ipynb"), path.join(root, "link.ipynb"));
    for (const target of [path.join(outside, "outside.ipynb"), "link.ipynb", path.relative(root, path.join(outside, "outside.ipynb"))]) {
      assert.equal((await workspace.run("notebook_edit", { path: target, ...replace })).isError, true);
      assert.equal((await workspace.run("read_file", { path: target })).isError, true);
    }
    assert.equal(readFileSync(path.join(outside, "outside.ipynb"), "utf8"), raw);
    writeFileSync(path.join(root, "data.txt"), raw);
    const wrongExtension = await workspace.run("notebook_edit", { path: "data.txt", ...replace });
    assert.equal(wrongExtension.isError, true);
    assert.match(wrongExtension.text, /\.ipynb/);
    assert.equal(readFileSync(path.join(root, "data.txt"), "utf8"), raw);
    writeFileSync(path.join(root, "invalid.ipynb"), "{not JSON");
    assert.equal((await workspace.run("notebook_edit", { path: "invalid.ipynb", ...replace })).isError, true);
    assert.equal(readFileSync(path.join(root, "invalid.ipynb"), "utf8"), "{not JSON");
    writeFileSync(path.join(root, "valid.ipynb"), raw);
    assert.equal((await workspace.run("notebook_edit", { path: "valid.ipynb", ...replace, cell_id: "missing" })).isError, true);
    assert.equal(readFileSync(path.join(root, "valid.ipynb"), "utf8"), raw);
  } finally { await workspace.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("issue #72 E: editing one cell leaves every other cell's text exactly as it was", () => {
  // Written like Jupyter does (indent 1), with values JSON.parse/stringify would change: a big integer, 1.0, an escape.
  const other = `{
   "cell_type": "code",
   "execution_count": 1.0,
   "id": "keep",
   "metadata": {"note": "caf\\u00e9"},
   "outputs": [{"data": {"text/plain": ["12345678901234567890123"]}, "metadata": {"n": 12345678901234567890123}, "output_type": "execute_result", "execution_count": 1.0}],
   "source": ["x = 1"]
  }`;
  const raw = `{\n "cells": [\n  ${other},\n  {\n   "cell_type": "markdown",\n   "id": "edit",\n   "metadata": {},\n   "source": ["old"]\n  }\n ],\n "metadata": {"v": 1.0},\n "nbformat": 4,\n "nbformat_minor": 5\n}\n`;
  const replaced = editNotebook(raw, { cell_id: "edit", edit_mode: "replace", new_source: "new\n" }).content;
  assert.ok(replaced.includes(other), "the untouched cell is byte-for-byte the same");
  assert.ok(replaced.includes('"metadata": {"v": 1.0}'));
  assert.deepEqual(JSON.parse(replaced).cells[1].source, ["new\n"]);
  const inserted = editNotebook(raw, { cell_index: 1, edit_mode: "insert", new_source: "y = 2" }).content;
  assert.ok(inserted.includes(other));
  assert.equal(JSON.parse(inserted).cells.length, 3);
  assert.equal(typeof JSON.parse(inserted).cells[1].id, "string");
  const appended = editNotebook(raw, { edit_mode: "insert", new_source: "z" }).content;
  assert.ok(appended.includes(other));
  assert.deepEqual(JSON.parse(appended).cells.map((c: { source: string[] }) => c.source.join("")), ["x = 1", "old", "z"]);
  const deleted = editNotebook(raw, { cell_id: "edit", edit_mode: "delete" }).content;
  assert.ok(deleted.includes(other));
  assert.equal(JSON.parse(deleted).cells.length, 1);
  const first = editNotebook(raw, { cell_index: 0, edit_mode: "delete" }).content;
  assert.equal(JSON.parse(first).cells[0].id, "edit");
  const none = editNotebook(editNotebook(first, { cell_index: 0, edit_mode: "delete" }).content, { edit_mode: "insert", new_source: "a" }).content;
  assert.deepEqual(JSON.parse(none).cells.map((c: { source: string[] }) => c.source), [["a"]]);
});

test("issue #72 E: a cell inserted into an nbformat 4.4 notebook has no id", () => {
  const raw = JSON.stringify({ nbformat: 4, nbformat_minor: 4, metadata: {}, cells: [{ cell_type: "code", metadata: {}, source: [], outputs: [], execution_count: null }] }, null, 1) + "\n";
  const out = JSON.parse(editNotebook(raw, { edit_mode: "insert", new_source: "x" }).content);
  assert.equal("id" in out.cells[1], false);
  const minified = JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] });
  const added = editNotebook(minified, { edit_mode: "insert", new_source: "x" }).content;
  assert.equal(JSON.parse(added).cells.length, 1);
  assert.doesNotMatch(added, /\n/);
});
