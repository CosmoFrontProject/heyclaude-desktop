// Offline smoke of document reading in the bundled main process: run from desktop with
//   npx tsx test/documents-bundle.smoke.ts            (the bundle runs under this Node)
//   npx tsx test/documents-bundle.smoke.ts --electron (the bundle runs under Electron's Node, ELECTRON_RUN_AS_NODE=1)
// It builds an isolated Workspace harness with electron-vite's main-process transforms (the real config), then reads
// a .docx, .xlsx, .pptx and two PDFs through read_file. This checks what unit tests under tsx cannot: that the worker
// thread's code survives bundling (it is taken from the functions' own source), and that pdf.js and its character
// maps are found from the bundle. No UI, no saved accounts, no API calls, no running app are touched.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PDF_GBK_FONT, makeDocx, makePdf, makePptx, makeXlsx, slideShape, wordParagraph, wordTable } from "../../test/fixtures/documents";

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL("..", import.meta.url));
const repo = path.dirname(desktop);
const root = await mkdtemp(path.join(os.tmpdir(), "hc-documents-bundle-"));
const fixture = path.join(root, "workspace");
const home = path.join(root, "home");
const cleanEnv = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home };
const useElectron = process.argv.includes("--electron");

async function run(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  const child = spawn(executable, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (data) => { output += String(data); });
  child.stderr.on("data", (data) => { output += String(data); });
  const timer = setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already exited */ } }, 90_000);
  try {
    const [code, signal] = await once(child, "close");
    assert.equal(code, 0, `${path.basename(executable)} exited (${signal ?? code}):\n${output}`);
    return output;
  } finally { clearTimeout(timer); }
}

try {
  await mkdir(home);
  await mkdir(fixture);
  await writeFile(path.join(fixture, "report.docx"), makeDocx(wordParagraph("Bundle heading", { style: "Heading1" }) + wordTable([["a", "b"], ["1", "2"]])));
  await writeFile(path.join(fixture, "book.xlsx"), makeXlsx([{ name: "Sheet", rows: `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>42</v></c></row>` }], { strings: ["shared"] }));
  await writeFile(path.join(fixture, "deck.pptx"), makePptx([{ shapes: slideShape(["Slide title"], { placeholder: "title" }), notes: ["a note"] }]));
  await writeFile(path.join(fixture, "paper.pdf"), makePdf([["Bundled PDF text"], []]));
  await writeFile(path.join(fixture, "chinese.pdf"), makePdf([["\xC4\xE3\xBA\xC3"]], { font: PDF_GBK_FONT }));

  const app = path.join(root, "app");
  await mkdir(app);
  await symlink(path.join(desktop, "node_modules"), path.join(app, "node_modules"), "dir");
  const electronVersion = require("electron/package.json").version as string;
  await writeFile(path.join(app, "package.json"), JSON.stringify({ name: "documents-smoke", version: "1.0.0", type: "module", main: "out/main/index.mjs", devDependencies: { electron: electronVersion } }));
  const entry = path.join(app, "entry.ts");
  await writeFile(entry, `
import assert from "node:assert/strict";
import { Workspace } from ${JSON.stringify(path.join(repo, "src/client/tools.ts"))};
const workspace = new Workspace(${JSON.stringify(fixture)});
try {
  const read = async (file) => { const result = await workspace.run("read_file", { path: file }); assert.ok(!result.isError, result.text); return result.text; };
  assert.match(await read("report.docx"), /^\\[Word document[^\\n]*\\n +1\\t# Bundle heading\\n +2\\t\\n +3\\t\\| a \\| b \\|/);
  assert.match(await read("book.xlsx"), /\\| 1 \\| shared \\| 42 \\|/);
  assert.match(await read("deck.pptx"), /## 第 1 页\\n +2\\t\\n +3\\t### Slide title\\n[^]*### 备注\\n[^]*a note/);
  assert.match(await read("paper.pdf"), /^\\[PDF document, 2 pages[^\\n]*\\n +1\\t## 第 1 页\\n +2\\t\\n +3\\tBundled PDF text\\n[^]*no text on this page/);
  assert.match(await read("chinese.pdf"), /\\t你好$/);
  console.log("DOCUMENTS_SMOKE_OK node=" + process.versions.node + (process.versions.electron ? " electron=" + process.versions.electron : ""));
} finally { await workspace.close(); }
`);
  const config = path.join(app, "electron.vite.config.mjs");
  await writeFile(config, `
import original from ${JSON.stringify(path.join(desktop, "electron.vite.config.ts"))};
// The real main-process settings; the managed-server close hook belongs to the normal desktop build.
export default {
  main: { ...original.main, root: ${JSON.stringify(app)}, envDir: ${JSON.stringify(app)}, plugins: [],
    build: { ...original.main.build, outDir: ${JSON.stringify(path.join(app, "out/main"))},
      rollupOptions: { ...original.main.build.rollupOptions, input: ${JSON.stringify(entry)}, output: { entryFileNames: "index.mjs" } } } }
};
`);
  const vite = path.join(path.dirname(require.resolve("electron-vite/package.json")), "bin/electron-vite.js");
  const outputFile = path.join(app, "out/main/index.mjs");
  await run(process.execPath, [vite, "build", "--config", config], app, cleanEnv);
  const runtime = useElectron ? require("electron") as string : process.execPath;
  const built = await run(runtime, [outputFile], app, useElectron ? { ...cleanEnv, ELECTRON_RUN_AS_NODE: "1" } : cleanEnv);
  assert.match(built, /DOCUMENTS_SMOKE_OK node=\d/);
  console.log(`PASS electron-vite build: bundled read_file reads .docx, .xlsx, .pptx and PDF (${built.trim().split("\n").pop()})`);
} finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
