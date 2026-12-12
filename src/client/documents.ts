// Text of PDF, .docx, .xlsx and .pptx files, for read_file and the desktop preview pane (one implementation).
// These files are untrusted, so they are parsed in a worker thread that gets only the file's bytes: it has no
// environment variables, cannot print, and is terminated at the time limit or when the process grows by more than
// the memory limit. One document is read at a time. Limits: DOCUMENT_LIMITS in ../limits.ts.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { DOCUMENT_LIMITS, MAX_DOCUMENT_FILE_BYTES } from "../limits.js";
import { createTextTools } from "./documents/text.js";
import { createXmlTools } from "./documents/xml.js";
import { createZipReader } from "./documents/zip.js";
import { createOfficeExtractors } from "./documents/office.js";
import { createPdfExtractor } from "./documents/pdf.js";
import { documentWorkerMain, type DocumentKind, type DocumentReply, type DocumentRequest, type DocumentResult } from "./documents/worker.js";

export { DOCUMENT_LIMITS, MAX_DOCUMENT_FILE_BYTES } from "../limits.js";
export type { DocumentKind, DocumentResult } from "./documents/worker.js";

/**
 * As the search worker: the functions' own source is the worker's code, so no file URL or TS loader is needed, in
 * tsx, in the bundled main process and inside app.asar alike. `__name` is the label helper tsx's transform may call;
 * `__import` keeps the dynamic import (of pdf.js) out of any bundler's reach.
 */
const WORKER_SOURCE = [
  "const __name = (value) => value;",
  "const __import = (url) => import(url);",
  `(${documentWorkerMain.toString()})(${createTextTools.toString()},${createXmlTools.toString()},${createZipReader.toString()},${createOfficeExtractors.toString()},${createPdfExtractor.toString()},require,__import);`,
].join("\n");

const KINDS: Record<string, DocumentKind> = { ".pdf": "pdf", ".docx": "docx", ".xlsx": "xlsx", ".pptx": "pptx" };
/** The kind of document a file name says it is (by extension, any case). */
export function documentKind(file: string): DocumentKind | undefined {
  const extension = path.extname(file).toLowerCase();
  return Object.hasOwn(KINDS, extension) ? KINDS[extension] : undefined;
}

/**
 * Whether the first bytes (up to 1024) are what the extension promises: "document" for a PDF header or a ZIP,
 * "protected" for the container Office uses for password-protected files and for the old binary formats.
 * Anything else (a text file named .pdf, an empty file) is left to read_file's ordinary handling.
 */
export function documentSignature(kind: DocumentKind, head: Uint8Array): "document" | "protected" | undefined {
  const bytes = Buffer.from(head.buffer, head.byteOffset, Math.min(head.byteLength, 1024));
  if (kind === "pdf") return bytes.includes("%PDF-") ? "document" : undefined;
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50) return "document";
  return bytes.length >= 8 && bytes.readUInt32BE(0) === 0xd0cf11e0 && bytes.readUInt32BE(4) === 0xa1b11ae1 ? "protected" : undefined;
}

export interface ExtractOptions {
  /** For the desktop preview: document text is escaped for the Markdown renderer, notes and errors are in Chinese. */
  preview?: boolean;
  signal?: AbortSignal;
  /** Tighter limits (the preview shows less text; tests). */
  limits?: Partial<DocumentRequest["limits"]>;
}

const TERMINATE_GRACE_MS = 2000;
const MAX_WAITING = 16;
let busy = false, workers = 0;
const waiting: Array<() => void> = [];
/** For tests: worker threads alive right now. */
export function activeDocumentWorkers(): number { return workers; }

let pdfFiles: NonNullable<DocumentRequest["pdf"]> | undefined;
/** pdf.js is loaded by the worker from its package folder: plain files, next to app.asar in a packaged app. */
function locatePdf(zh: boolean): NonNullable<DocumentRequest["pdf"]> {
  if (pdfFiles) return pdfFiles;
  let folder: string;
  try { folder = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json")); }
  catch { throw new Error(zh ? "这个客户端里读不了 PDF（没有安装 pdfjs-dist）" : "PDF text extraction is not available in this client: the pdfjs-dist package is not installed (run npm install)."); }
  const unpacked = folder.replace(/([\\/])app\.asar([\\/])/, "$1app.asar.unpacked$2");
  if (unpacked !== folder && existsSync(path.join(unpacked, "legacy", "build", "pdf.min.mjs"))) folder = unpacked;
  const build = path.join(folder, "legacy", "build");
  return pdfFiles = {
    moduleUrl: pathToFileURL(path.join(build, "pdf.min.mjs")).href,
    workerUrl: pathToFileURL(path.join(build, "pdf.worker.min.mjs")).href,
    cmapDir: path.join(folder, "cmaps"),
  };
}

/**
 * Extract the text of one document from its bytes. Rejects with a message for the reader when the file is refused
 * (encrypted, damaged, a decompression bomb, …) or reading it had to be stopped.
 */
export function extractDocument(data: Uint8Array, kind: DocumentKind, options: ExtractOptions = {}): Promise<DocumentResult> {
  const { signal } = options;
  const say = (en: string, zh: string) => options.preview ? zh : en;
  const limits = { ...DOCUMENT_LIMITS, ...options.limits };
  if (data.byteLength > MAX_DOCUMENT_FILE_BYTES) {
    return Promise.reject(new Error(say(`The document is ${data.byteLength} bytes, above the ${MAX_DOCUMENT_FILE_BYTES / 1024 / 1024}MB limit; it was not read.`, `文件太大（超过 ${MAX_DOCUMENT_FILE_BYTES / 1024 / 1024} MB），没有读取`)));
  }
  if (waiting.length >= MAX_WAITING) return Promise.reject(new Error(say("Too many documents are waiting to be read; try again shortly.", "等待读取的文件太多，请稍后再试")));
  return new Promise((resolve, reject) => {
    let worker: Worker | undefined, settled = false, holding = false;
    let timer: ReturnType<typeof setTimeout> | undefined, watchdog: ReturnType<typeof setInterval> | undefined;
    const release = () => {
      if (!holding) return;
      holding = false;
      busy = false;
      waiting.shift()?.();
    };
    const finish = (error: Error | undefined, result?: DocumentResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(watchdog);
      signal?.removeEventListener("abort", onAbort);
      const index = waiting.indexOf(start);
      if (index !== -1) waiting.splice(index, 1);
      if (error) reject(error); else resolve(result!);
      if (!worker) { release(); return; }
      // The next document waits until this worker is gone (the memory check measures one at a time), but not
      // longer than the grace time.
      const slot = setTimeout(release, TERMINATE_GRACE_MS);
      slot.unref();
      const gone = () => { clearTimeout(slot); release(); };
      worker.terminate().then(gone, gone);
    };
    const tooMuchMemory = () => new Error(say(
      "Reading this document needed too much memory and was stopped; nothing was extracted. The file may be built to exhaust memory (a decompression bomb).",
      "读取这个文件占用的内存过多，已停止"));
    const onAbort = () => finish(new Error(say("Reading the document was cancelled.", "已取消读取")));
    const start = () => {
      if (settled) return;
      holding = busy = true;
      try {
        const request: DocumentRequest = { kind, data: new Uint8Array(data), preview: !!options.preview, limits, pdf: kind === "pdf" ? locatePdf(!!options.preview) : undefined };
        const before = process.memoryUsage.rss();
        worker = new Worker(WORKER_SOURCE, {
          eval: true, workerData: request, transferList: [request.data.buffer as ArrayBuffer], execArgv: [], env: {}, stdout: true, stderr: true,
          resourceLimits: { maxOldGenerationSizeMb: limits.heapMb },
        });
        workers++;
        worker.once("exit", () => workers--);
        // Nothing the parser prints is shown anywhere.
        worker.stdout.resume();
        worker.stderr.resume();
        worker.once("message", (message: DocumentReply) => { if (message.ok) finish(undefined, message.result); else finish(new Error(message.error)); });
        worker.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? tooMuchMemory()
          : new Error(say(`The document could not be read; it may be damaged (${error.message}).`, `文件读不了，可能已损坏（${error.message}）`))));
        worker.once("exit", (code) => finish(new Error(say(`The document reader stopped unexpectedly (code ${code}); nothing was extracted.`, `读取意外中止（代码 ${code}）`))));
        timer = setTimeout(() => finish(new Error(say(
          `Reading this document took longer than ${limits.timeoutMs / 1000} seconds and was stopped; nothing was extracted.`,
          `读取超过 ${limits.timeoutMs / 1000} 秒，已停止`))), limits.timeoutMs);
        // Buffers a PDF inflates live outside the V8 heap that resourceLimits bounds: watch the process instead.
        watchdog = setInterval(() => { if (process.memoryUsage.rss() - before > limits.memoryGrowthBytes) finish(tooMuchMemory()); }, 100);
      } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    else if (!busy) start();
    else waiting.push(start);
  });
}

const NAMES: Record<DocumentKind, string> = { pdf: "PDF document", docx: "Word document (.docx)", xlsx: "Excel workbook (.xlsx)", pptx: "PowerPoint presentation (.pptx)" };
const DETAILS: Record<DocumentKind, string> = {
  pdf: "the text layer of each page, without images or layout",
  docx: "headings, paragraphs, lists and tables as Markdown, without images, headers or comments",
  xlsx: "each sheet as a Markdown table of cell values; formulas show their last saved result",
  pptx: "the text and speaker notes of each slide, without images or layout",
};
/** The line read_file puts before the extracted text. */
export function documentHeader(kind: DocumentKind, bytes: number, result: DocumentResult): string {
  const size = bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
  const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
  const count = result.count === undefined ? ""
    : kind === "pdf" ? `${plural(result.count, "page")}, `
      : kind === "docx" ? `${plural(result.count, "page")} when last saved, `
        : `${plural(result.count, kind === "xlsx" ? "sheet" : "slide")}, `;
  return `[${NAMES[kind]}, ${count}${size}. Below is text extracted from it (${DETAILS[kind]}); line numbers count this text, not the file. edit_file and write_file cannot change the document.]`;
}
