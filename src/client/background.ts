// Background commands and monitors that run on the user's machine, owned by one session.
// Output goes to files outside the workspace; completion and monitor lines are reported as events.
import { commandShell, stopWindowsTree } from "./windows.js";
import { spawn, type ChildProcess } from "node:child_process";
import { close as closeFd, ftruncate, mkdtempSync, openSync, promises as fs, read as readFd, statSync, write as writeFd, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { commandEnvironment } from "./command-environment.js";
import { type ProcessRegistry, trackProcessGroup } from "./process-registry.js";
import { clipStart, clipEnd, MAX_RESULT_BYTES, MAX_RESULT_CHARS } from "./result-budget.js";
import {
  MAX_BACKGROUND_TASKS, MONITOR_DEFAULT_MS, MONITOR_MAX_MS, MONITOR_MIN_MS, MONITOR_BATCH_MS, TASK_OUTPUT_MAX_LINES, TERM_GRACE_MS,
  MONITOR_FLOOD_LINES, MONITOR_FLOOD_BYTES, MONITOR_FLOOD_WINDOW_MS as FLOOD_WINDOW_MS, MONITOR_MAX_LINE as MAX_LINE,
  BACKGROUND_OUTPUT_HEAD_BYTES, BACKGROUND_OUTPUT_TAIL_BYTES, BACKGROUND_READ_BYTES, BACKGROUND_WRITE_HIGH_WATER,
} from "../limits.js";

export type BackgroundEvent =
  | { kind: "task_exit"; id: string; command: string; code: number | null; signal: string | null; outputFile: string; tail: string }
  | { kind: "monitor_lines"; id: string; description: string; lines: string[] }
  | { kind: "monitor_end"; id: string; description: string; reason: "exit" | "timeout" | "stopped" | "flood"; code?: number | null; events: number;
      command: string; startedAt: number; lastEventAt?: number; endedAt: number };

export interface BackgroundTask {
  id: string;
  kind: "bash" | "monitor";
  command: string;
  description?: string;
  status: "running" | "exited" | "stopped";
  code?: number | null;
  startedAt: number;
  endedAt?: number;
  outputFile: string;
  events?: number; // monitors: how many line batches were reported
  lastEventAt?: number; // monitors: when the last line batch was reported
}

/** The output limits, from src/limits.ts unless a test passes smaller ones. */
export interface BackgroundLimits {
  /** An output file keeps its first headBytes and its last tailBytes to 2×tailBytes. */
  headBytes: number;
  tailBytes: number;
  /** task_output and the exit event read at most this much of the file's end. */
  readBytes: number;
  /** Output waiting to be written beyond this pauses the command's pipes. */
  highWater: number;
  /** A monitor writing more than this many stdout lines or bytes within FLOOD_WINDOW_MS is stopped. */
  floodLines: number;
  floodBytes: number;
}

export interface BackgroundOptions extends Partial<BackgroundLimits> {
  /** Where the session's output directory is created; the system temporary directory by default. */
  tmpDir?: string;
  processes?: ProcessRegistry;
}

const DEFAULT_LIMITS: BackgroundLimits = {
  headBytes: BACKGROUND_OUTPUT_HEAD_BYTES, tailBytes: BACKGROUND_OUTPUT_TAIL_BYTES, readBytes: BACKGROUND_READ_BYTES,
  highWater: BACKGROUND_WRITE_HIGH_WATER, floodLines: MONITOR_FLOOD_LINES, floodBytes: MONITOR_FLOOD_BYTES,
};

const DIR_PREFIX = "heyclaude-tasks-";
// mkdtemp adds six characters from [A-Za-z0-9]; anything else is not a directory this class made.
const DIR_NAME = /^heyclaude-tasks-[A-Za-z0-9]{6}$/;

const writeAsync = promisify(writeFd), readAsync = promisify(readFd), truncateAsync = promisify(ftruncate), closeAsync = promisify(closeFd);

const isContinuation = (byte: number) => (byte & 0xc0) === 0x80;

/**
 * One task's output file, bounded: its first `headBytes` stay, and once the rest passes 2×`tailBytes` it is cut to
 * its last `tailBytes` behind a note saying how much was dropped. So the file holds at most about
 * headBytes + 2×tailBytes whatever the command writes, and an agent can still read it with head/tail/grep.
 * Writes, the cuts and reads through `exclusive` happen one at a time, so a reader never sees a half-made cut.
 */
export class CappedOutputFile {
  private fd: number | undefined;
  private size = 0; // bytes now in the file
  private written = 0; // output bytes written to it, including those cut out since
  private headEnd: number | undefined; // set at the first cut, on a UTF-8 character boundary
  private markerBytes = 0;
  private queue: Buffer[] = [];
  private queued = 0;
  private scheduled = false;
  private closed = false;
  private chain: Promise<unknown> = Promise.resolve();
  private drained: Array<() => void> = [];
  /** Output that could not be saved after a write error. */
  lost = 0;
  error: Error | undefined;

  constructor(readonly file: string, private caps: Pick<BackgroundLimits, "headBytes" | "tailBytes" | "highWater">) {
    try { this.fd = openSync(file, "w+", 0o600); } catch (e) { this.error = e as Error; }
  }

  /** Bytes of output dropped from the middle of the file so far. */
  get omitted(): number { return this.written - (this.size - this.markerBytes); }
  /** How much of the beginning the file keeps once it has been cut. */
  get keptHead(): number { return this.headEnd ?? this.caps.headBytes; }

  /** Queue text for the file. False means the caller should pause its source until onDrain. */
  write(text: string): boolean {
    if (!text) return true;
    if (this.fd === undefined || this.error || this.closed) { this.lost += Buffer.byteLength(text); return true; }
    const data = Buffer.from(text);
    this.queue.push(data);
    this.queued += data.length;
    this.schedule();
    return this.queued < this.caps.highWater;
  }

  onDrain(fn: () => void): void {
    if (this.queued < this.caps.highWater) fn();
    else this.drained.push(fn);
  }

  /** Run fn after every write queued so far, and before any queued later. Never rejects if fn does not. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Write what is queued and close the file. Never rejects. */
  close(): Promise<void> {
    return this.exclusive(async () => {
      if (this.closed) return;
      await this.flush();
      this.closed = true;
      const fd = this.fd;
      this.fd = undefined;
      if (fd !== undefined) await closeAsync(fd).catch(() => undefined);
    });
  }

  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    // One batch per turn, so reads queued meanwhile are not starved by a command that keeps writing.
    void this.exclusive(async () => { this.scheduled = false; await this.flush(); });
  }

  private async flush(): Promise<void> {
    if (!this.queue.length || this.fd === undefined || this.error) return;
    const data = this.queue.length === 1 ? this.queue[0] : Buffer.concat(this.queue);
    this.queue = [];
    try {
      await writeAll(this.fd, data, this.size);
      this.size += data.length;
      this.written += data.length;
      this.queued -= data.length;
      if (this.size > this.keptHead + this.markerBytes + 2 * this.caps.tailBytes) await this.cut();
    } catch (e) {
      this.error = e as Error;
      this.lost += this.queued;
      this.queued = 0;
      this.queue = [];
    }
    if (this.queued < this.caps.highWater) for (const fn of this.drained.splice(0)) fn();
  }

  /** Keep the head and the last tailBytes; replace what lies between with a note on how much was dropped. */
  private async cut() {
    const fd = this.fd!;
    if (this.headEnd === undefined) {
      // Back off to the start of a character, so the head does not end in a broken one.
      const at = Math.max(0, this.caps.headBytes - 3), probe = Buffer.alloc(this.caps.headBytes + 1 - at);
      await readAll(fd, probe, at);
      let end = this.caps.headBytes;
      while (end > at && isContinuation(probe[end - at])) end--;
      this.headEnd = end;
    }
    const tail = Buffer.alloc(this.caps.tailBytes);
    await readAll(fd, tail, this.size - tail.length);
    let skip = 0;
    while (skip < 3 && isContinuation(tail[skip])) skip++;
    const kept = tail.subarray(skip);
    const omitted = this.written - this.headEnd - kept.length;
    const marker = Buffer.from(`\n[heyClaude: ${omitted} bytes of output omitted here. This file keeps the first ${this.headEnd} bytes and about the last ${this.caps.tailBytes} bytes.]\n`);
    await writeAll(fd, Buffer.concat([marker, kept]), this.headEnd);
    this.size = this.headEnd + marker.length + kept.length;
    this.markerBytes = marker.length;
    await truncateAsync(fd, this.size);
  }
}

async function writeAll(fd: number, data: Buffer, position: number) {
  for (let done = 0; done < data.length;) done += (await writeAsync(fd, data, done, data.length - done, position + done)).bytesWritten;
}

async function readAll(fd: number, into: Buffer, position: number): Promise<number> {
  let got = 0;
  while (got < into.length) {
    const { bytesRead } = await readAsync(fd, into, got, into.length - got, position + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  return got;
}

/** The last maxBytes of a file, decoded, without a broken character at either end. A missing file reads as empty. */
async function readEnd(file: string, maxBytes: number): Promise<{ text: string; start: number; size: number }> {
  const handle = await fs.open(file, "r").catch((e) => { if (e?.code === "ENOENT") return undefined; throw e; });
  if (!handle) return { text: "", start: 0, size: 0 };
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes), data = Buffer.alloc(size - start);
    let got = 0;
    while (got < data.length) {
      const { bytesRead } = await handle.read(data, got, data.length - got, start + got);
      if (!bytesRead) break;
      got += bytesRead;
    }
    let skip = 0;
    if (start > 0) while (skip < Math.min(3, got) && isContinuation(data[skip])) skip++;
    // A concurrent writer may not have finished the last UTF-8 character; StringDecoder holds it back.
    return { text: new StringDecoder("utf8").write(data.subarray(skip, got)), start: start + skip, size };
  } finally { await handle.close(); }
}

/** A running sum over the last windowMs. */
class WindowCounter {
  private items: Array<{ at: number; n: number }> = [];
  private first = 0;
  private total = 0;
  constructor(private windowMs: number) {}
  add(at: number, n: number): number {
    if (n) { this.items.push({ at, n }); this.total += n; }
    while (this.first < this.items.length && at - this.items[this.first].at >= this.windowMs) this.total -= this.items[this.first++].n;
    if (this.first > 1024 && this.first * 2 > this.items.length) { this.items = this.items.slice(this.first); this.first = 0; }
    return this.total;
  }
}

const OWNER_FILE = "owner.json";

/**
 * Issue #72 E: remove the output folders that crashed or force-quit sessions left in the temporary directory. Only a
 * folder this code made (name pattern, a real directory owned by this user, not a symlink) whose owner file names a
 * process that no longer exists; folders without that file (older versions) and those of live processes (another
 * heyClaude, the terminal client) stay. Returns how many were removed. Never throws.
 */
export async function sweepStaleTaskDirs(tmpDir = os.tmpdir(), alive: (pid: number) => boolean = processAlive): Promise<number> {
  let removed = 0;
  let names: string[];
  try { names = await fs.readdir(tmpDir); } catch { return 0; }
  for (const name of names) {
    if (!DIR_NAME.test(name)) continue;
    const dir = path.join(tmpDir, name);
    try {
      const st = await fs.lstat(dir);
      if (!st.isDirectory() || (typeof process.getuid === "function" && st.uid !== process.getuid())) continue;
      const owner = JSON.parse(await fs.readFile(path.join(dir, OWNER_FILE), "utf8"));
      if (!Number.isInteger(owner?.pid) || owner.pid <= 0 || owner.pid === process.pid || alive(owner.pid)) continue;
      const again = await fs.lstat(dir);
      if (again.dev !== st.dev || again.ino !== st.ino) continue;
      await fs.rm(dir, { recursive: true, force: true });
      removed++;
    } catch { /* no owner file, unreadable, or already gone */ }
  }
  return removed;
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Process groups of background tasks and monitors whose pipes are still open, across all managers. */
const liveGroups = new Set<number>();

/**
 * Issue #72 E: on process exit (quitting the app included), SIGKILL every background group that is still there. Exit
 * handlers cannot wait, so this is the synchronous backstop behind dispose()'s SIGTERM and grace.
 */
export function killBackgroundNow(): void {
  for (const group of liveGroups) {
    if (group <= 1) continue;
    try { process.kill(-group, "SIGKILL"); } catch { /* already gone */ }
  }
  liveGroups.clear();
}
process.on("exit", killBackgroundNow);

export class BackgroundManager {
  private dir: string;
  private dirParent: string;
  private dirIdentity: { dev: number; ino: number };
  private limits: BackgroundLimits;
  private procs = new Map<string, ChildProcess>();
  private tasks = new Map<string, BackgroundTask>();
  private files = new Map<string, CappedOutputFile>();
  private seq = 0;
  private disposed = false;
  /** Settles when a task's shell has exited and its pipes have closed. */
  private closed = new WeakMap<ChildProcess, Promise<void>>();

  constructor(private root: string, private onEvent: (e: BackgroundEvent) => void, private onChange: () => void = () => {}, private options: BackgroundOptions = {}) {
    const { tmpDir, processes: _, ...limits } = options;
    this.limits = { ...DEFAULT_LIMITS, ...Object.fromEntries(Object.entries(limits).filter(([, v]) => v !== undefined)) };
    this.dirParent = path.resolve(tmpDir ?? os.tmpdir());
    this.dir = mkdtempSync(path.join(this.dirParent, DIR_PREFIX));
    const st = statSync(this.dir);
    this.dirIdentity = { dev: st.dev, ino: st.ino };
    // Issue #72 E: which process made it, so a later launch can remove it once that process is gone (a crash skips
    // dispose). Best effort: without the file the folder is simply never swept.
    try { writeFileSync(path.join(this.dir, OWNER_FILE), JSON.stringify({ pid: process.pid }), { mode: 0o600, flag: "wx" }); } catch { /* not swept */ }
  }

  /** The directory holding this session's output files; removed by dispose. */
  get outputDir(): string { return this.dir; }

  list(): BackgroundTask[] { return [...this.tasks.values()].map((t) => ({ ...t })); }
  running(): number { return [...this.tasks.values()].filter((t) => t.status === "running").length; }

  private spawnShell(command: string, cwd = this.root): ChildProcess {
    const env = commandEnvironment();
    const shell = commandShell(env);
    // detached: its own process group, so stop() can end the whole tree (pipelines, child servers).
    const child = spawn(shell, ["-lc", command], { cwd, env, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    // Issue #19: listed until its shell exits, so a launch after a crash can stop it (see process-registry.ts).
    const untrack = trackProcessGroup(child.pid, "background", this.options.processes);
    child.once("exit", untrack);
    child.once("error", untrack);
    // Issue #72 E: until its pipes close, the group is killed synchronously if the app exits (see killBackgroundNow).
    const group = child.pid;
    if (group && group > 1 && process.platform !== "win32") {
      liveGroups.add(group);
      this.closed.set(child, new Promise<void>((resolve) => {
        const done = () => { liveGroups.delete(group); resolve(); };
        child.once("close", done);
        child.once("error", done);
      }));
    }
    return child;
  }

  private newTask(kind: BackgroundTask["kind"], command: string, description?: string): { t: BackgroundTask; out: CappedOutputFile } {
    if (this.disposed) throw new Error("This session has ended; it cannot start background tasks.");
    if (this.running() >= MAX_BACKGROUND_TASKS) throw new Error(`Too many background tasks running (max ${MAX_BACKGROUND_TASKS}). Stop one with task_stop first.`);
    const id = `${kind === "bash" ? "bg" : "mon"}${++this.seq}`;
    const t: BackgroundTask = { id, kind, command, description, status: "running", startedAt: Date.now(), outputFile: path.join(this.dir, `${id}.output`) };
    const out = new CappedOutputFile(t.outputFile, this.limits);
    this.tasks.set(id, t);
    this.files.set(id, out);
    return { t, out };
  }

  /**
   * Issue #72 E: spawn for a task already listed as running. When spawn throws, the task is removed again (it would
   * otherwise stay "running" for good: a slot taken, the session never idle, sleep blocked) and the error goes on.
   */
  private spawnTask(t: BackgroundTask, out: CappedOutputFile, command: string, cwd: string): ChildProcess {
    try { return this.spawnShell(command, cwd); }
    catch (error) {
      this.tasks.delete(t.id);
      this.files.delete(t.id);
      void out.close();
      void fs.rm(t.outputFile, { force: true }).catch(() => {});
      this.onChange();
      throw error;
    }
  }

  startBash(command: string, cwd = this.root): BackgroundTask {
    const { t, out } = this.newTask("bash", command);
    const child = this.spawnTask(t, out, command, cwd);
    this.procs.set(t.id, child);
    this.collect(child.stdout!, out);
    this.collect(child.stderr!, out);
    child.on("close", (code, signal) => {
      this.finish(async () => {
        await out.close();
        this.procs.delete(t.id);
        if (t.status === "running") t.status = "exited";
        t.code = code; t.endedAt = Date.now();
        this.onChange();
        if (t.status === "stopped") return; // the agent or user stopped it: no completion event
        this.onEvent({ kind: "task_exit", id: t.id, command, code, signal, outputFile: t.outputFile, tail: await this.tail(t, 20) });
      });
    });
    this.onChange();
    return { ...t };
  }

  startMonitor(command: string, description: string, timeoutMs = MONITOR_DEFAULT_MS, cwd = this.root): BackgroundTask {
    const { t, out } = this.newTask("monitor", command, description);
    t.events = 0;
    const child = this.spawnTask(t, out, command, cwd);
    this.procs.set(t.id, child);
    this.collect(child.stderr!, out);
    let partial = "", partialCut = false, batch: string[] = [], timer: NodeJS.Timeout | undefined, ended = false;
    const lineRate = new WindowCounter(FLOOD_WINDOW_MS), byteRate = new WindowCounter(FLOOD_WINDOW_MS);
    const flush = () => {
      timer = undefined;
      if (!batch.length) return;
      t.events!++;
      t.lastEventAt = Date.now();
      this.onEvent({ kind: "monitor_lines", id: t.id, description, lines: batch });
      batch = [];
      this.onChange();
    };
    const end = (reason: "exit" | "timeout" | "stopped" | "flood", code?: number | null) => {
      if (ended) return;
      ended = true;
      clearTimeout(deadline);
      if (timer) clearTimeout(timer);
      flush();
      if (t.status === "running") t.status = reason === "exit" ? "exited" : "stopped";
      t.code = code; t.endedAt = Date.now();
      this.onChange();
      this.onEvent({ kind: "monitor_end", id: t.id, description, reason, code, events: t.events!,
        command: t.command, startedAt: t.startedAt, lastEventAt: t.lastEventAt, endedAt: t.endedAt! });
    };
    const clipLine = (line: string, cut: boolean) => cut || line.length > MAX_LINE ? clipStart(line, MAX_LINE) + "…" : line;
    const decoder = new StringDecoder("utf8");
    const accept = (text: string, bytes: number) => {
      if (!out.write(text)) { child.stdout!.pause(); out.onDrain(() => child.stdout!.resume()); }
      // After the end (a flood, the time limit) the rest only goes to the file; no event follows monitor_end.
      if (ended) return;
      const parts = text.split("\n");
      for (let i = 0; i < parts.length - 1; i++) batch.push(i ? clipLine(parts[i], false) : clipLine(partial + parts[0], partialCut));
      if (parts.length > 1) { partial = ""; partialCut = false; }
      // A line still waiting for its newline keeps only what would be reported of it.
      partial += parts[parts.length - 1];
      if (partial.length > MAX_LINE) { partial = clipStart(partial, MAX_LINE); partialCut = true; }
      const now = Date.now();
      const lines = lineRate.add(now, parts.length - 1), size = byteRate.add(now, bytes);
      if (lines > this.limits.floodLines || size > this.limits.floodBytes) {
        // One chunk can hold thousands of short lines; the last batch reports no more than a window allows.
        batch.splice(this.limits.floodLines);
        this.kill(t.id); end("flood"); return;
      }
      if (!timer && batch.length) timer = setTimeout(flush, MONITOR_BATCH_MS);
    };
    child.stdout!.on("data", (d: Buffer) => accept(decoder.write(d), d.length));
    child.stdout!.on("end", () => accept(decoder.end(), 0));
    child.on("close", (code) => {
      this.procs.delete(t.id);
      if (partial && !ended) batch.push(clipLine(partial, partialCut));
      partial = "";
      this.finish(() => out.close());
      end(t.status === "stopped" ? "stopped" : "exit", code);
    });
    const duration = Number.isFinite(timeoutMs) ? Math.min(Math.max(timeoutMs, MONITOR_MIN_MS), MONITOR_MAX_MS) : MONITOR_DEFAULT_MS;
    const deadline = setTimeout(() => { this.kill(t.id); end("timeout"); }, duration);
    this.onChange();
    return { ...t };
  }

  async output(id: string, tailLines?: number): Promise<string> {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`No background task with id ${id}`);
    const out = this.files.get(id);
    // A verbose command must not take the room reserved for the actual output.
    const command = clipStart(t.command, 2000, 4000);
    const commandNote = command.length < t.command.length ? `…[${t.command.length - command.length} command characters omitted]` : "";
    let head = `[${t.id}] ${t.kind} · ${t.status}${t.code != null ? ` · exit ${t.code}` : ""} · ${command}${commandNote}\n`;
    const { text, start, size } = await this.readEnd(t);
    if (out && out.omitted > 0) head += `[The output file is capped: ${out.omitted} bytes from the middle of the output were discarded while the command ran. The file keeps the first ${out.keptHead} bytes and about the last ${this.limits.tailBytes} bytes.]\n`;
    if (out?.error) head += `[Saving the output failed (${(out.error as NodeJS.ErrnoException).code ?? out.error.message}); ${out.lost} later bytes were not saved.]\n`;
    const lines = tailLines === undefined ? undefined : Number.isFinite(tailLines) ? Math.max(1, Math.min(Math.floor(tailLines), TASK_OUTPUT_MAX_LINES)) : TASK_OUTPUT_MAX_LINES;
    const trimmed = lines === undefined ? text : text.replace(/\n$/, "");
    const empty = this.disposed && !size ? "(the output file was removed when the session ended)" : "(no output yet)";
    const all = lines === undefined ? [] : trimmed.split("\n");
    const body = (lines === undefined ? text : all.slice(-lines).join("\n")) || empty;
    // What is shown starts inside the part of the file that was not read: say so even when it fits.
    const cutAtRead = start > 0 && (lines === undefined || all.length <= lines);
    const bodyBytes = Buffer.byteLength(body);
    const hint = `Use task_output tail_lines for a smaller tail, or bash head/tail/cut on ${JSON.stringify(t.outputFile)} for other portions.]\n`;
    // Only the file's end was read when start > 0, so the characters before it are not counted.
    const note = start > 0
      ? (_chars: number, bytes: number) => `[Earlier output truncated: ${bytes} UTF-8 bytes omitted. ${hint}`
      : (chars: number, bytes: number) => `[Earlier output truncated: ${chars} characters / ${bytes} UTF-8 bytes omitted. ${hint}`;
    // Reserving the largest possible counts guarantees the final note also fits. Clip the tail here;
    // the executor's fallback keeps the head, which would otherwise hide the real end of CJK output.
    const reserve = note(body.length, Math.max(bodyBytes, size));
    const clipped = clipEnd(body, Math.min(30_000, MAX_RESULT_CHARS - head.length - reserve.length),
      MAX_RESULT_BYTES - Buffer.byteLength(head) - Buffer.byteLength(reserve));
    if (clipped.length >= body.length && !cutAtRead) return head + clipped;
    const omittedBytes = start > 0 ? start + Buffer.byteLength(trimmed) - Buffer.byteLength(clipped) : bodyBytes - Buffer.byteLength(clipped);
    return note(body.length - clipped.length, omittedBytes) + head + clipped;
  }

  stop(id: string): string {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`No background task with id ${id}`);
    if (t.status !== "running") return `${id} is not running (${t.status}).`;
    t.status = "stopped";
    this.kill(id);
    this.onChange();
    return `Stopped ${id}.`;
  }

  stopAll(): number {
    let n = 0;
    for (const t of this.tasks.values()) if (t.status === "running") { t.status = "stopped"; this.kill(t.id); n++; }
    if (n) this.onChange();
    return n;
  }

  /**
   * End of the session: stop every task, refuse new ones and remove the output directory. Only the directory
   * this manager made is removed, and only while it is still that same directory (not a symlink or a
   * replacement). Open files keep taking the stopped commands' last output until they close. Never rejects.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    const children = [...this.procs.values()];
    this.stopAll();
    // Issue #72 E: wait for the stopped groups, and SIGKILL what is left after the grace here instead of on an unref'd
    // timer that dies with the app. A group whose pipes are still open has a member, so its number is still its own.
    const waits = children.map((child) => this.closed.get(child)).filter((p): p is Promise<void> => !!p);
    if (waits.length) {
      let timer: NodeJS.Timeout | undefined;
      const graceOver = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), TERM_GRACE_MS); });
      const result = await Promise.race([Promise.all(waits).then(() => "done" as const), graceOver]);
      clearTimeout(timer);
      if (result === "timeout") {
        for (const child of children) if (child.pid && liveGroups.has(child.pid)) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }
        await Promise.race([Promise.all(waits), new Promise((resolve) => setTimeout(resolve, 1000))]);
      }
    }
    try {
      if (path.dirname(this.dir) !== this.dirParent || !DIR_NAME.test(path.basename(this.dir))) return;
      const st = await fs.lstat(this.dir);
      if (!st.isDirectory() || st.dev !== this.dirIdentity.dev || st.ino !== this.dirIdentity.ino) return;
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) return;
      await fs.rm(this.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch { /* already gone, or not ours to remove */ }
  }

  private kill(id: string) {
    const child = this.procs.get(id);
    if (!child?.pid) return;
    if (process.platform === "win32") { stopWindowsTree(child.pid); return; }
    const group = -child.pid, pid = child.pid;
    try { process.kill(group, "SIGTERM"); } catch { /* already gone */ }
    // Issue #72 E: only while the group still holds the task's pipes: then it still exists, so its number cannot have
    // been reused by an unrelated process group.
    setTimeout(() => { if (!liveGroups.has(pid)) return; try { process.kill(group, "SIGKILL"); } catch { /* gone */ } }, TERM_GRACE_MS).unref();
  }

  /** Read through the task's file, so a cut in progress is never seen half-done. */
  private readEnd(t: BackgroundTask) {
    const out = this.files.get(t.id), read = () => readEnd(t.outputFile, this.limits.readBytes);
    return out ? out.exclusive(read) : read();
  }

  private async tail(t: BackgroundTask, n: number): Promise<string> {
    try {
      const { text } = await this.readEnd(t);
      return clipEnd(text.replace(/\n$/, "").split("\n").slice(-n).join("\n"), 4000);
    } catch (e) {
      return `(could not read the output: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
    }
  }

  /** Completion work runs from event callbacks; a failure there must not become an unhandled rejection. */
  private finish(fn: () => Promise<void>) {
    fn().catch((e) => { console.error("heyclaude: background task completion failed:", (e as Error)?.name ?? "error"); });
  }

  /** One decoder per pipe prevents split characters from being interleaved with another pipe's bytes. */
  private collect(stream: NodeJS.ReadableStream, out: CappedOutputFile): void {
    const decoder = new StringDecoder("utf8");
    stream.on("data", (chunk: Buffer) => {
      if (!out.write(decoder.write(chunk))) { stream.pause(); out.onDrain(() => stream.resume()); }
    });
    stream.on("end", () => { out.write(decoder.end()); });
  }
}
