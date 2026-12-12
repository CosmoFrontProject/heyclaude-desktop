import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ServerMsg, WorkspaceInfo } from "../protocol.js";
import { removeStaleTemporaries, writeStateAtomic } from "./atomic-write.js";

/** Dropped first when the log is full: streamed text and issue #18's display-only data. */
const DISPLAY_FIRST: ReadonlySet<ServerMsg["type"]> = new Set(["text_delta", "thinking_delta", "tool_progress", "context_usage"]);
const protectedMessage = (message: ServerMsg) => ["tool_call", "permission_request", "cancel", "turn_end"].includes(message.type);

/** Gaps are explicit: losing even one delta invalidates older cursors. */
export class ReplayLog {
  private entries: Array<{ message: ServerMsg; bytes: number }> = [];
  private bytes = 0;
  private droppedThrough = 0;
  constructor(private maxMessages = 5000, private maxBytes = 10 * 1024 * 1024) {}

  append(message: ServerMsg) {
    const bytes = Buffer.byteLength(JSON.stringify(message));
    while (this.entries.length + 1 > this.maxMessages || this.bytes + bytes > this.maxBytes) {
      let index = this.entries.findIndex((entry) => DISPLAY_FIRST.has(entry.message.type));
      if (index < 0) index = this.entries.findIndex((entry) => !protectedMessage(entry.message));
      if (index < 0) {
        if (!protectedMessage(message)) { this.droppedThrough = Math.max(this.droppedThrough, message.seq!); return; }
        throw new Error("Replay log is full of protected messages.");
      }
      const [removed] = this.entries.splice(index, 1);
      this.bytes -= removed.bytes;
      this.droppedThrough = Math.max(this.droppedThrough, removed.message.seq!);
    }
    this.entries.push({ message, bytes });
    this.bytes += bytes;
  }

  /**
   * Issue #72: the client reattached with cursor `seq`, so it has everything up to there. Those entries are dropped now
   * instead of filling the log until text has to be evicted (which turns a later reconnect into a gap), except the ones
   * `keep` says are still waiting for an answer. A cursor older than `seq` is a gap from now on.
   */
  acknowledge(seq: number, keep: (message: ServerMsg) => boolean = () => false) {
    if (!Number.isSafeInteger(seq) || seq <= this.droppedThrough) return;
    this.entries = this.entries.filter((entry) => {
      if (entry.message.seq! > seq || keep(entry.message)) return true;
      this.bytes -= entry.bytes;
      return false;
    });
    this.droppedThrough = seq;
  }

  after(seq: number): ServerMsg[] | undefined {
    if (seq < this.droppedThrough) return undefined;
    return this.entries.filter((entry) => entry.message.seq! > seq && entry.message.type !== "ready").map((entry) => entry.message);
  }
}

/** Tool timeouts consume only time during which a client is attached. */
export class AttachedDeadline {
  private timer?: NodeJS.Timeout;
  private startedAt = 0;
  constructor(private remaining: number, private expired: () => void) {}
  resume() {
    if (this.timer) return;
    this.startedAt = performance.now();
    this.timer = setTimeout(() => { this.timer = undefined; this.expired(); }, Math.max(0, this.remaining));
  }
  pause() {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.remaining -= performance.now() - this.startedAt;
  }
  cancel() { this.pause(); }
}

/** Sequence numbers handed out per state-file write (issue #16): a crash skips at most this many. */
export const SEQ_BLOCK = 1000;

export interface SessionRecord {
  sessionId: string;
  secretHash: string;
  workspace: WorkspaceInfo;
  /** Last sequence number handed out. The state file holds the reserved bound instead (see TranscriptStore.nextSeq). */
  seq: number;
  /** In memory only: the bound last written as `seq` to the state file. Every number handed out is at or below it. */
  seqReserved?: number;
  createdAt: number;
  /** Last time a run used this record; expiry counts from here when a keep period is configured. */
  usedAt?: number;
  /** Written by older servers; ignored now. */
  expiresAt?: number;
  /** Claude Code reported native transcript lines it could not save; cleared once a resumed run has told its client. */
  writesLost?: { errorCode: string; at: number };
  /**
   * Issue #21: this session began as a fork of session `source`. The native transcript it forks from was copied into
   * this session's own directory (`transcript`, relative to it; its file name is Claude Code's session ID `resume`),
   * so the fork never depends on the source's directory. Until this session has a transcript of its own (Claude Code
   * writes it with the first message), every start forks again from that copy, cut after the chain entry `at`
   * (absent: the whole transcript).
   */
  fork?: { source: string; transcript: string; resume: string; at?: string };
  /**
   * Issue #65: Claude Code's own session ID, when it is no longer `sessionId`. `/clear` makes the CLI start a new
   * native session (a new `<id>.jsonl`); resuming, forking and titles follow the one it uses now.
   */
  native?: string;
}

/** Where a fork starts (see TranscriptStore.forkPoint). */
export type ForkPoint = { file: string; resume: string; at?: string };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");

export class TranscriptStore {
  /** State-file writes since start (reported by /status; each one is an atomic write with two fsyncs). */
  writes = 0;
  /** keepMs undefined: never delete kept transcripts (the default). */
  constructor(readonly root: string, private keepMs?: number, private seqBlock = SEQ_BLOCK) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    this.removeStaleTemporaries(Date.now() - 60_000);
  }
  /**
   * Issue #72 D: `state.json.<pid>.<uuid>.tmp` left in a session folder by a crash mid-write. Only those (a minute old
   * at least, so a write in progress is never touched); the records themselves are never removed here.
   */
  removeStaleTemporaries(before: number): number {
    let removed = 0;
    let names: string[];
    try { names = readdirSync(this.root); } catch { return 0; }
    for (const name of names) if (uuid.test(name)) removed += removeStaleTemporaries(path.join(this.root, name), "state.json", before);
    return removed;
  }
  directory(sessionId: string) {
    if (!uuid.test(sessionId)) throw new Error("Invalid session ID.");
    return path.join(this.root, sessionId);
  }
  create(workspace: WorkspaceInfo) {
    const secret = randomBytes(32).toString("base64url");
    const now = Date.now();
    // The first block is reserved by this initial write.
    const record: SessionRecord = { sessionId: randomUUID(), secretHash: hash(secret), workspace, seq: 0, seqReserved: this.seqBlock, createdAt: now, usedAt: now };
    mkdirSync(this.directory(record.sessionId), { mode: 0o700 });
    mkdirSync(path.join(this.directory(record.sessionId), "work"), { mode: 0o700 });
    this.save(record);
    return { record, secret };
  }
  save(record: SessionRecord) {
    const file = path.join(this.directory(record.sessionId), "state.json");
    this.writes++;
    // The file's seq is the reserved bound, so this and older servers both continue above every number sent.
    const { seqReserved, ...stored } = record;
    writeStateAtomic(file, JSON.stringify({ ...stored, seq: Math.max(record.seq, seqReserved ?? 0) }));
  }
  /**
   * The next sequence number. The state file must hold a bound at or above every number handed out, so a restart
   * (even after a crash) continues above the clients' cursors. The bound is written once per block, not per message:
   * the file is written before the first number past the old bound is used.
   */
  nextSeq(record: SessionRecord): number {
    const next = record.seq + 1;
    if (next > (record.seqReserved ?? 0)) {
      // Issue #66: the new block counts only once it is on disk. After a failed write the record keeps its old bound,
      // so a later number is never above what the state file holds.
      const { seqReserved, usedAt, expiresAt } = record;
      record.seqReserved = next + this.seqBlock - 1;
      record.usedAt = Date.now();
      delete record.expiresAt;
      try { this.save(record); }
      catch (error) {
        record.seqReserved = seqReserved;
        record.usedAt = usedAt;
        if (expiresAt !== undefined) record.expiresAt = expiresAt;
        throw error;
      }
    }
    record.seq = next;
    return next;
  }
  /**
   * Best effort: usedAt only drives retention, and on a full disk a failed write here must not end the run or skip
   * what the CLI reports as it exits. The sequence bound (nextSeq) is never written best effort.
   */
  touch(record: SessionRecord) {
    record.usedAt = Date.now();
    delete record.expiresAt;
    try { this.save(record); } catch { /* retried at the next turn end or stop */ }
  }
  expiresAt(record: SessionRecord): number | undefined {
    return this.keepMs === undefined ? undefined : (record.usedAt ?? record.createdAt) + this.keepMs;
  }
  private expired(record: SessionRecord) { const at = this.expiresAt(record); return at !== undefined && at <= Date.now(); }
  authenticate(sessionId: string, secret: string): SessionRecord | undefined {
    if (!uuid.test(sessionId) || typeof secret !== "string" || secret.length > 1024) return;
    try {
      const record = JSON.parse(readFileSync(path.join(this.directory(sessionId), "state.json"), "utf8")) as SessionRecord;
      const actual = Buffer.from(hash(secret), "hex"), expected = Buffer.from(record.secretHash, "hex");
      if (record.sessionId !== sessionId || expected.length !== actual.length || !timingSafeEqual(expected, actual)) return;
      delete record.seqReserved; // never stored; a loaded seq is already a bound
      return record;
    } catch { return; }
  }
  /** Issue #65: the native session Claude Code continues for this record (its current one after a `/clear`). */
  nativeId(record: SessionRecord): string {
    return typeof record.native === "string" && uuid.test(record.native) ? record.native : record.sessionId;
  }
  /**
   * The native transcript Claude Code wrote for this session, when it has one with content. `native` is the file's
   * session ID when Claude Code switched to another one (issue #65); the directory is always the record's own.
   */
  transcriptFile(sessionId: string, native = sessionId): string | undefined {
    if (!uuid.test(native)) return undefined;
    const projects = path.join(this.directory(sessionId), ".claude", "projects");
    if (!existsSync(projects)) return undefined;
    for (const entry of readdirSync(projects, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(projects, entry.name, `${native}.jsonl`);
      try { if (statSync(file).isFile() && statSync(file).size > 0) return file; } catch { /* not this one */ }
    }
    return undefined;
  }
  /** The copy a fork starts from, while the fork has no transcript of its own yet (issue #21). */
  private forkCopy(record: SessionRecord): string | undefined {
    if (!record.fork || this.transcriptFile(record.sessionId, this.nativeId(record))) return undefined;
    const file = path.join(this.directory(record.sessionId), record.fork.transcript);
    try { return statSync(file).isFile() && statSync(file).size > 0 ? file : undefined; } catch { return undefined; }
  }
  /** Issue #21: the next start of this session forks again from its copy (it has no transcript of its own yet). */
  pendingFork(record: SessionRecord): ForkPoint | undefined {
    const file = this.forkCopy(record);
    return file && record.fork ? { file, resume: record.fork.resume, ...(record.fork.at ? { at: record.fork.at } : {}) } : undefined;
  }
  available(record: SessionRecord) {
    if (this.expired(record)) return false;
    return !!this.transcriptFile(record.sessionId, this.nativeId(record)) || !!this.forkCopy(record);
  }
  /**
   * Issue #21: where a fork of `source` starts. `beforeMessageId` is a user message ID the source received (Claude
   * Code keeps it as that message's `uuid`); the fork keeps every chain entry before it, so Claude Code is resumed at
   * the message's `parentUuid` (`resumeSessionAt` keeps entries up to and including the one it names; checked against
   * the bundled CLI). "empty": the message has no parent (it was the first), so the fork is a plain new session.
   * A source that is itself an unstarted fork forks from its own copy.
   */
  async forkPoint(source: SessionRecord, beforeMessageId?: string): Promise<ForkPoint | "empty" | "unavailable" | "not_found"> {
    if (this.expired(source)) return "unavailable";
    const own = this.transcriptFile(source.sessionId, this.nativeId(source));
    const pending = own ? undefined : this.pendingFork(source);
    const file = own ?? pending?.file;
    if (!file) return "unavailable";
    const resume = own ? this.nativeId(source) : pending!.resume;
    if (beforeMessageId === undefined) return { file, resume, ...(pending?.at ? { at: pending.at } : {}) };
    let text: string;
    try { text = await readFile(file, "utf8"); } catch { return "unavailable"; }
    for (const line of text.split("\n")) {
      if (!line.includes(beforeMessageId)) continue;
      let entry: { type?: unknown; uuid?: unknown; parentUuid?: unknown; isSidechain?: unknown };
      try { entry = JSON.parse(line); } catch { continue; } // a line still being written
      if (entry.type !== "user" || entry.uuid !== beforeMessageId || entry.isSidechain === true) continue;
      if (entry.parentUuid === null || entry.parentUuid === undefined) return "empty";
      return typeof entry.parentUuid === "string" ? { file, resume, at: entry.parentUuid } : "not_found";
    }
    return "not_found";
  }
  /**
   * Issue #21: a new session (own ID, own secret) that starts from a copy of the fork point's transcript, placed in
   * its own directory under the same project folder name. Copying keeps the fork whole when the source is continued
   * or removed from the sidebar; neither transcript is ever deleted here.
   */
  createFork(workspace: WorkspaceInfo, sourceId: string, point: ForkPoint) {
    const created = this.create(workspace);
    const projects = path.join(this.directory(created.record.sessionId), ".claude", "projects");
    const target = path.join(projects, path.basename(path.dirname(point.file)), path.basename(point.file));
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(point.file, target);
    created.record.fork = { source: sourceId, transcript: path.relative(this.directory(created.record.sessionId), target), resume: point.resume,
      ...(point.at ? { at: point.at } : {}) };
    this.save(created.record);
    return created;
  }
  prune(active: ReadonlySet<string>) {
    if (this.keepMs === undefined) return;
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !uuid.test(entry.name) || active.has(entry.name)) continue;
      try {
        const record = JSON.parse(readFileSync(path.join(this.directory(entry.name), "state.json"), "utf8")) as SessionRecord;
        if (this.expired(record)) rmSync(this.directory(entry.name), { recursive: true, force: true });
      } catch { /* A damaged record is retained for manual recovery. */ }
    }
  }
}
