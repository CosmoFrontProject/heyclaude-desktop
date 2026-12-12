// Adapted from clouddev-base src/tools/search.ts (MIT; see LICENSE.clouddev-base).
import { lstatSync, realpathSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { credentialSearchRules, type CredentialSearchRules } from "./credential-paths.js";
import { fitResult, MAX_RESULT_BYTES, MAX_RESULT_CHARS } from "./result-budget.js";
import { createGlobMatchers } from "./search/glob-match.js";
import { createGitIgnore } from "./search/gitignore.js";
import { createGitIndex } from "./search/git-index.js";
import { createFileList } from "./search/file-list.js";
import { searchWorkerMain, type SearchRequest, type SearchReply, type WorkerMessage } from "./search/worker.js";

import { SEARCH_TIMEOUT_MS, MAX_LISTED_FILES, MAX_SEARCHED_FILE_BYTES, MAX_SEARCH_RESULTS, DEFAULT_GREP_RESULTS, DEFAULT_GLOB_RESULTS, BINARY_PROBE_BYTES, SEARCH_FILE_LIMITS, MAX_GREP_LINE_CHARS } from "../limits.js";
export { SEARCH_TIMEOUT_MS, MAX_LISTED_FILES, MAX_SEARCHED_FILE_BYTES, MAX_SEARCH_RESULTS } from "../limits.js";
export const { compileGlob, compileWildmatch } = createGlobMatchers();

/** No filesystem URL or TS loader is needed in a worker, including inside app.asar.
 * tsx's esbuild keepNames transform may insert __name calls in function bodies;
 * that helper only labels functions and is supplied locally in the isolated worker.
 */
const WORKER_SOURCE = [
  "const __name = (value) => value;",
  `(${searchWorkerMain.toString()})(${createGlobMatchers.toString()},${createGitIgnore.toString()},${createGitIndex.toString()},${createFileList.toString()},require);`,
].join("\n");

export interface SearchControl {
  timeoutMs?: number;
  fileLimit?: number;
  signal?: AbortSignal;
  workspaceRoot?: string;
  protectedPaths?: string[];
  credentialRules?: CredentialSearchRules;
}
export interface SearchOptions extends SearchControl {
  pattern: string;
  maxResults?: number;
  glob?: string;
  ignoreCase?: boolean;
  filesOnly?: boolean;
}
export interface SearchResult { text: string; isError?: boolean }

export function grep(target: string, displayRoot: string, options: SearchOptions): Promise<SearchResult> {
  return search("grep", target, displayRoot, options);
}
export function glob(target: string, displayRoot: string, options: SearchOptions): Promise<SearchResult> {
  return search("glob", target, displayRoot, options);
}

function positiveLimit(value: number | undefined, fallback: number, maximum: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error(`${label} must be an integer between 1 and ${maximum}.`);
  return value;
}

async function search(op: "grep" | "glob", target: string, displayRoot: string, options: SearchOptions): Promise<SearchResult> {
  if (typeof options.pattern !== "string") throw new Error("pattern must be a string.");
  // One root resolution on the main thread; enumeration, sorting, matching and all reads happen in the worker.
  const stats = lstatSync(target);
  if (stats.isSymbolicLink()) return { text: "[Not searched: symlinks are not followed.]", isError: true };
  const request: SearchRequest = {
    op, target, displayRoot, expectedRealTarget: realpathSync.native(target),
    boundary: realpathSync.native(options.workspaceRoot ?? displayRoot),
    pattern: options.pattern, glob: options.glob, ignoreCase: options.ignoreCase, filesOnly: options.filesOnly,
    maxResults: positiveLimit(options.maxResults, op === "grep" ? DEFAULT_GREP_RESULTS : DEFAULT_GLOB_RESULTS, MAX_SEARCH_RESULTS, "max_results"),
    fileLimit: positiveLimit(options.fileLimit, MAX_LISTED_FILES, MAX_LISTED_FILES, "fileLimit"),
    protectedPaths: options.protectedPaths ?? [], credentialRules: options.credentialRules ?? credentialSearchRules(),
    maxOutputChars: MAX_RESULT_CHARS, maxOutputBytes: MAX_RESULT_BYTES,
    maxSearchedBytes: MAX_SEARCHED_FILE_BYTES, binaryProbeBytes: BINARY_PROBE_BYTES, maxLineChars: MAX_GREP_LINE_CHARS, fileLimits: SEARCH_FILE_LIMITS,
  };
  const timeout = positiveLimit(options.timeoutMs, SEARCH_TIMEOUT_MS, SEARCH_TIMEOUT_MS, "timeoutMs");
  const reply = await runInWorker(request, timeout, options.signal);
  // An error reply (e.g. the single named file was not searched) explains itself; "No matches" would mislead.
  const text = [...reply.notes.map((note) => `[${note}]`),
    ...(reply.items.length ? reply.items : reply.isError && reply.notes.length ? [] : [op === "grep" ? "No matches" : "No files matched"])].join("\n");
  const hint = op === "grep"
    ? "Narrow pattern/path/glob, or use bash to save matches and read_file to page through them."
    : "Narrow pattern/path or list a smaller directory with read_file.";
  return { text: fitResult(text, hint, reply.isError), ...(reply.isError ? { isError: true } : {}) };
}

let active = 0;
let workers = 0;
const ANSWER_GRACE_MS = 250;
const TERMINATE_GRACE_MS = 2000;
const waiting: Array<() => void> = [];
export function activeSearchWorkers(): number { return workers; }

function runInWorker(request: SearchRequest, timeoutMs: number, signal?: AbortSignal): Promise<SearchReply> {
  if (waiting.length >= 32) return Promise.resolve({ items: [], notes: ["Too many searches are running or waiting; try again shortly."], isError: true });
  // The deadline includes queueing. Even a pathological JS regex is stopped by terminate().
  return new Promise((resolve, reject) => {
    let worker: Worker | undefined, settled = false, hasSlot = false;
    const release = () => {
      if (!hasSlot) return;
      hasSlot = false;
      active--;
      waiting.shift()?.();
    };
    const finish = (reply?: SearchReply, error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const index = waiting.indexOf(start);
      if (index !== -1) waiting.splice(index, 1);
      // Release only when the worker is gone, so rapid cancellation cannot exceed the concurrency bound.
      // Issue #72 E: a worker stuck in a blocking system call may take long to terminate. The answer waits for it at
      // most ANSWER_GRACE_MS, and its slot is released after TERMINATE_GRACE_MS anyway, so one stuck search cannot
      // hold every session's searches (the slots are shared) until the app restarts.
      let answered = false;
      const answer = () => { if (answered) return; answered = true; error ? reject(error) : resolve(reply!); };
      if (!worker) { release(); answer(); return; }
      const quick = setTimeout(answer, ANSWER_GRACE_MS);
      const slot = setTimeout(release, TERMINATE_GRACE_MS);
      slot.unref();
      const gone = () => { clearTimeout(quick); clearTimeout(slot); release(); answer(); };
      worker.terminate().then(gone, gone);
    };
    const onAbort = () => finish({ items: [], notes: ["Search was cancelled."], isError: true });
    const timer = setTimeout(() => finish({ items: [], notes: [`Search stopped after ${timeoutMs / 1000} seconds (time limit); remaining files were not searched. Narrow path/glob or simplify the JavaScript regular expression.`], isError: true }), timeoutMs);
    const start = () => {
      if (settled) return;
      hasSlot = true;
      active++;
      try {
        worker = new Worker(WORKER_SOURCE, {
          eval: true, workerData: request, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 512 },
        });
        workers++;
        worker.once("exit", () => workers--);
        worker.once("message", (message: WorkerMessage) => {
          if (message.ok) finish(message.reply);
          else finish(undefined, new Error(message.error));
        });
        worker.once("error", (error) => finish(undefined, error));
        worker.once("exit", (code) => { if (!settled) finish(undefined, new Error(`Search worker exited unexpectedly (code ${code}).`)); });
      } catch (error) { finish(undefined, error); }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    else if (active < 4) start();
    else waiting.push(start);
  });
}
