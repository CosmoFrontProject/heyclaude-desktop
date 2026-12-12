// Paging scenarios adapted from clouddev-base test/file-safety.test.ts (MIT license).
// Original MIT copyright and permission notice: ../src/client/shell.ts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Workspace } from "../src/client/tools.js";
import { MAX_RESULT_BYTES, MAX_RESULT_CHARS } from "../src/client/result-budget.js";

function setup(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "hc-budget-"));
  const ws = new Workspace(root);
  t.after(async () => { await ws.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { root, ws };
}
function check(text: string) {
  assert.ok(text.length <= MAX_RESULT_CHARS, `characters: ${text.length}`);
  assert.ok(Buffer.byteLength(text) <= MAX_RESULT_BYTES, `bytes: ${Buffer.byteLength(text)}`);
  assert.equal(Buffer.from(text).toString("utf8"), text, "no split surrogate pairs");
}

test("read_file pages whole lines within both budgets and continuation loses no lines", async (t) => {
  const { root, ws } = setup(t);
  for (const token of ["abcdef", "中文😀"]) {
    const lines = Array.from({ length: 2000 }, (_, i) => `${i}:${token.repeat(12)}`);
    writeFileSync(path.join(root, "large.txt"), lines.join("\n"));
    const seen: string[] = [];
    let offset = 1;
    do {
      const result = await ws.run("read_file", { path: "large.txt", offset });
      assert.equal(result.isError, undefined);
      check(result.text);
      const page = result.text.split("\n").filter((line) => /^\s*\d+\t/.test(line));
      for (const [i, line] of page.entries()) {
        assert.equal(Number(line.slice(0, line.indexOf("\t"))), offset + i);
        seen.push(line.slice(line.indexOf("\t") + 1));
      }
      assert.ok(page.length > 0);
      offset += page.length;
      if (offset <= lines.length) {
        assert.match(result.text, new RegExp(`^\\[Showing lines \\d+-${offset - 1} of 2000\\. Use offset=${offset} to continue\\.\\]`));
        const updatedHeader = `[Showing lines ${offset - page.length}-${offset} of 2000. Use offset=${offset + 1} to continue.]`;
        const larger = updatedHeader + "\n" + page.join("\n") + `\n${String(offset).padStart(6)}\t${lines[offset - 1]}`;
        assert.ok(larger.length > MAX_RESULT_CHARS || Buffer.byteLength(larger) > MAX_RESULT_BYTES, "page uses all available whole-line room");
      }
      if (token === "中文😀" && offset < lines.length) assert.ok(result.text.length < 30_000, "UTF-8 byte ceiling binds before character ceiling");
    } while (offset <= lines.length);
    assert.deepEqual(seen, lines);
    const limited = await ws.run("read_file", { path: "large.txt", offset: 2, limit: 3 });
    assert.equal(limited.text.split("\n").filter((line) => /^\s*\d+\t/.test(line)).length, 3);
  }
});

test("read_file long lines show only a safe beginning with bash continuation guidance", async (t) => {
  const { root, ws } = setup(t);
  for (const token of ["x", "中文😀"]) {
    writeFileSync(path.join(root, "long.txt"), token.repeat(100_000) + "\nnext line");
    const result = await ws.run("read_file", { path: "long.txt" });
    check(result.text);
    assert.match(result.text, /^\[Line 1 exceeds.*only its beginning/);
    assert.match(result.text, /bash.*cut -c.*head -c.*offset=2/);
    assert.doesNotMatch(result.text, /\uFFFD|next line/);
    assert.match((await ws.run("read_file", { path: "long.txt", offset: 2 })).text, /next line/);
  }
});

test("read_file fits a complete last page that only fits without a paging note", async (t) => {
  const { root, ws } = setup(t);
  writeFileSync(path.join(root, "boundary.txt"), "x".repeat(44_970) + "\nlast");
  const result = await ws.run("read_file", { path: "boundary.txt" });
  check(result.text);
  assert.match(result.text, /^\s+1\t/);
  assert.ok(result.text.endsWith("     2\tlast"));
  assert.doesNotMatch(result.text, /truncated|exceeds|Showing/);
});

test("read_file caps 2000 lines and paginates notebook readable output", async (t) => {
  const { root, ws } = setup(t);
  writeFileSync(path.join(root, "many.txt"), "x\n".repeat(3000));
  const many = await ws.run("read_file", { path: "many.txt", limit: 5000 });
  check(many.text);
  assert.match(many.text, /^\[Showing lines 1-2000 of 3000.*offset=2001/);
  const book = { nbformat: 4, cells: [{ cell_type: "markdown", source: Array.from({ length: 1800 }, () => "中文😀".repeat(15) + "\n") }] };
  writeFileSync(path.join(root, "book.ipynb"), JSON.stringify(book));
  const result = await ws.run("read_file", { path: "book.ipynb" });
  check(result.text);
  assert.match(result.text, /^\[Showing lines/);
  assert.match(result.text, /Cell 0/);
  assert.doesNotMatch(result.text, /"nbformat"/);
  const next = Number(result.text.match(/offset=(\d+)/)![1]);
  check((await ws.run("read_file", { path: "book.ipynb", offset: next })).text);
});

test("directory, grep, bash and error results all obey both executor budgets", async (t) => {
  const { root, ws } = setup(t);
  mkdirSync(path.join(root, "entries"));
  for (let i = 0; i < 650; i++) writeFileSync(path.join(root, "entries", `${String(i).padStart(4, "0")}-${"中文".repeat(35)}`), "");
  const directory = await ws.run("read_file", { path: "entries" });
  check(directory.text);
  assert.match(directory.text, /^\[Showing entries.*offset=/);
  const next = Number(directory.text.match(/offset=(\d+)/)![1]);
  check((await ws.run("read_file", { path: "entries", offset: next })).text);
  writeFileSync(path.join(root, "matches.txt"), "match 中文😀\n".repeat(9000));
  const grep = await ws.run("grep", { path: "matches.txt", pattern: "match", max_results: 10_000 });
  check(grep.text);
  assert.match(grep.text, /^\[Result truncated:.*Narrow pattern/);
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  const bash = await ws.run("bash", { command: `${quote(process.execPath)} -e ${quote('process.stdout.write("中文😀\\n".repeat(15000))')}` });
  check(bash.text);
  const error = await ws.run("read_file", { path: "../" + "字".repeat(50_000) });
  check(error.text);
  assert.equal(error.isError, true);
});

test("web_fetch local mock returns a bounded result through Workspace.run", async (t) => {
  const { ws } = setup(t);
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end((req.url === "/ascii" ? "abc" : "中文😀").repeat(40_000));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as netAddress).port;
    for (const page of ["ascii", "unicode"]) {
      const result = await ws.run("web_fetch", { url: `http://127.0.0.1:${port}/${page}`, max_chars: 100_000 }, { allowPrivateHost: "127.0.0.1" });
      assert.equal(result.isError, undefined, result.text.slice(0, 100));
      check(result.text);
      assert.match(result.text, /^\[.*truncated/i);
      assert.match(result.text, /bash/);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
type netAddress = { port: number };
