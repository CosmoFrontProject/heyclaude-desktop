// The worker thread that reads one document (see ../documents.ts). It gets the file's bytes, never a path, and
// answers with text. It has no way to print, and the globals that reach the network are removed before any file
// content is looked at.
import type { DOCUMENT_LIMITS } from "../../limits.js";
import type { createTextTools } from "./text.js";
import type { createXmlTools } from "./xml.js";
import type { createZipReader } from "./zip.js";
import type { createOfficeExtractors } from "./office.js";
import type { createPdfExtractor } from "./pdf.js";

export type DocumentKind = "pdf" | "docx" | "xlsx" | "pptx";

export interface DocumentRequest {
  kind: DocumentKind;
  data: Uint8Array;
  /** For the desktop preview: Markdown-escaped text and Chinese notes. */
  preview: boolean;
  limits: { [K in keyof typeof DOCUMENT_LIMITS]: number };
  pdf?: { moduleUrl: string; workerUrl: string; cmapDir: string };
}

export interface DocumentResult {
  text: string;
  /** PDF pages, sheets, slides, or the page count Word last saved (often missing). */
  count?: number;
  /** The text limit was reached; the text ends with a line that says so. */
  truncated: boolean;
}

export type DocumentReply = { ok: true; result: DocumentResult } | { ok: false; error: string };

/** Kept self-contained so tsx, electron-vite dev and packaged apps use exactly the same worker (as the search worker). */
export function documentWorkerMain(
  makeText: typeof createTextTools,
  makeXml: typeof createXmlTools,
  makeZip: typeof createZipReader,
  makeOffice: typeof createOfficeExtractors,
  makePdf: typeof createPdfExtractor,
  nodeRequire: NodeJS.Require,
  importModule: (url: string) => Promise<any>,
) {
  const { parentPort, workerData } = nodeRequire("node:worker_threads") as typeof import("node:worker_threads");
  const request = workerData as DocumentRequest;
  const { limits } = request;
  const globals = globalThis as Record<string, unknown>;
  for (const name of ["fetch", "WebSocket", "EventSource", "XMLHttpRequest"]) { try { globals[name] = undefined; } catch { /* not configurable */ } }
  for (const name of ["log", "info", "warn", "error", "debug", "trace"] as const) console[name] = () => {};

  const text = makeText({
    preview: request.preview, zh: request.preview, maxChars: limits.maxTextChars, maxLineChars: limits.maxLineChars,
    rowChars: limits.rowChars, cellChars: limits.cellChars, columns: limits.sheetColumns + 1,
  });
  const deadline = Date.now() + limits.softTimeoutMs;
  const run = async (): Promise<DocumentResult> => {
    const out = text.output();
    let count: number | undefined;
    if (request.kind === "pdf") {
      if (!request.pdf) throw new Error("pdf.js location missing");
      ({ count } = await makePdf(nodeRequire, importModule, text)(request.data, out, { ...request.pdf, maxPages: limits.pdfPages, deadline }));
    } else {
      const file = Buffer.from(request.data.buffer, request.data.byteOffset, request.data.byteLength);
      const zip = makeZip(nodeRequire, text.fail).open(file, {
        entries: limits.zipEntries, entryBytes: limits.zipEntryBytes, totalBytes: limits.zipTotalBytes, ratio: limits.zipRatio, ratioFloorBytes: limits.zipRatioFloorBytes,
      });
      const office = makeOffice(makeXml(), text, {
        sheetRows: limits.sheetRows, sheetColumns: limits.sheetColumns, workbookCells: limits.workbookCells, sheets: limits.sheets, slides: limits.slides, deadline,
      });
      ({ count } = await office[request.kind](zip, out));
    }
    return { text: out.text(), count, truncated: out.full };
  };
  const reply = (message: DocumentReply) => parentPort!.postMessage(message);
  run().then((result) => reply({ ok: true, result }), (error) => {
    const message = String(error?.message ?? error).slice(0, 2000);
    reply({ ok: false, error: error?.expected ? message : text.say(`The document could not be read; it may be damaged (${message}).`, `文件读不了，可能已损坏（${message}）`) });
  });
}
