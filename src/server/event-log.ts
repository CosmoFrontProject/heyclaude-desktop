import fs from "node:fs";
import path from "node:path";

/**
 * Server event log (issue #14, item 4). One JSON object per line, owner-only (directory 0700, file 0600), size-capped
 * by rotating to `<file>.1`. It is separate from the desktop's `connection.log` and from `logs/server.log`, which holds
 * the server process's own stdout and stderr.
 *
 * Metadata only. Fields are typed, keys outside ServerLogFields are dropped, and every string must match a closed
 * shape (a code, a session ID prefix, an error class or Node error code). A prompt, a tool argument or output, a key
 * or a token cannot reach the file through these fields; a value that fails its shape is written as "invalid", so the
 * mistake shows up in the log. Issue #22 added `protocol`, and the error frame codes as `reason` values (a refused
 * connection, a failed turn's `turn_end`); a new field needs a RULES entry, or the compiler rejects it.
 */
export const SERVER_EVENTS = [
  "server_started",
  "server_stopping",
  "auth_failed",
  "connection_rejected",
  "session_started",
  "session_ended",
  "session_failed",
  "tool_call",
  "turn_end",
  "upstream_error",
  "transcript_writes_lost",
  "connection_failed", // issue #66: handling one connection threw; only that connection (and its session) ended
  "unhandled_error", // issue #66: a rejection nothing caught; logged, the server keeps running
  "side_question", // `/btw`: one side question ended; `reason` is how (answered, cancelled, or the refusal code). Never its text.
] as const;
export type ServerEvent = (typeof SERVER_EVENTS)[number];

/** Why a session stopped. Each code is the fixed reason behind one of the texts the server sends to clients. */
export const STOP_CODES = ["user_closed", "computer_offline", "server_restarting", "agent_ended", "agent_failed",
  "could_not_continue", "replay_limit", "replay_gap", "resumed_elsewhere"] as const;
export type StopCode = (typeof STOP_CODES)[number];

export interface ServerLogFields {
  session?: string; // first 8 hex digits of the session ID; the secret is never logged
  tool?: string; // local tool name, e.g. "bash"
  durationMs?: number;
  error?: boolean;
  stop?: StopCode;
  reason?: string; // fixed code: why a connection was refused, why a call was cancelled, or an SDK assistant error type
  status?: number; // upstream HTTP status
  transport?: "websocket" | "http";
  subtype?: string; // SDK result subtype
  turns?: number;
  resumed?: "new" | "transcript" | "fork";
  version?: string;
  errorName?: string; // class name of a thrown error, e.g. TypeError
  errorCode?: string; // Node system error code, e.g. ENOENT
  authFailures?: number;
  transcript?: boolean; // transcript_writes_lost: whether transcript lines were lost (else only the CLI's config)
  protocol?: number; // issue #22: the protocol version a client declared in its hello (1 when it declared none)
}

type Value = string | number | boolean;
type Rule = (value: unknown) => Value;

const CODE = /^[a-z][a-z0-9_]{0,39}$/;
const shaped = (pattern: RegExp): Rule => (value) => typeof value === "string" && pattern.test(value) ? value : "invalid";
const oneOf = (...allowed: string[]): Rule => (value) => typeof value === "string" && allowed.includes(value) ? value : "invalid";
const count: Rule = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : "invalid";
const flag: Rule = (value) => typeof value === "boolean" ? value : "invalid";

const RULES: Record<keyof ServerLogFields, Rule> = {
  session: shaped(/^[0-9a-f]{8}$/),
  tool: shaped(CODE),
  durationMs: count,
  error: flag,
  stop: shaped(CODE),
  reason: shaped(CODE),
  status: (value) => typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : "invalid",
  transport: oneOf("websocket", "http"),
  subtype: shaped(CODE),
  turns: count,
  resumed: oneOf("new", "transcript", "fork"),
  version: shaped(/^[0-9A-Za-z._+-]{1,40}$/),
  errorName: shaped(/^[A-Za-z][A-Za-z0-9]{0,39}$/),
  errorCode: shaped(/^(E[A-Z0-9]{1,20}|ERR_[A-Z0-9_]{1,40})$/),
  authFailures: count,
  transcript: flag,
  protocol: count,
};

export const SERVER_LOG_MAX_BYTES = 1024 * 1024;

/** `HEYCLAUDE_EVENT_LOG` if set; otherwise `logs/server-events.log` under the server's home (`~/.heyclaude`). */
export function serverEventLogFile(env: NodeJS.ProcessEnv, home: string): string {
  const file = env.HEYCLAUDE_EVENT_LOG ?? path.join(home, ".heyclaude", "logs", "server-events.log");
  if (!path.isAbsolute(file) || /[\x00-\x1f]/.test(file)) throw new Error("Invalid HEYCLAUDE_EVENT_LOG");
  return file;
}

export class ServerEventLog {
  constructor(readonly file: string, private readonly maxBytes = SERVER_LOG_MAX_BYTES) {}

  /** Never throws: a full disk or a damaged log directory must not affect serving. */
  write(event: ServerEvent, fields: ServerLogFields = {}): void {
    try {
      if (!(SERVER_EVENTS as readonly string[]).includes(event)) return;
      const entry: Record<string, Value> = { time: new Date().toISOString(), event };
      for (const key of Object.keys(RULES) as Array<keyof ServerLogFields>) {
        if (fields[key] !== undefined) entry[key] = RULES[key](fields[key]);
      }
      const line = `${JSON.stringify(entry)}\n`;
      const dir = path.dirname(this.file);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const info = fs.lstatSync(dir);
      if (!info.isDirectory() || info.isSymbolicLink()) return;
      fs.chmodSync(dir, 0o700);
      let size = 0;
      try {
        const current = fs.lstatSync(this.file);
        if (!current.isFile()) return;
        size = current.size;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return; }
      if (size > 0 && size + Buffer.byteLength(line) > this.maxBytes) fs.renameSync(this.file, `${this.file}.1`);
      const fd = fs.openSync(this.file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
      try { fs.fchmodSync(fd, 0o600); fs.writeSync(fd, line); } finally { fs.closeSync(fd); }
    } catch { /* Logging is best effort. */ }
  }
}

/**
 * The beta-stripping proxy (strip-betas.ts, not changed for this) reports a failure as one line:
 * "[strip-betas] <method> <path> -> <status> <body>" for an HTTP error, or "... failed: <message>" when the gateway
 * cannot be reached. Only the status is kept; the body and the message are dropped.
 */
export function proxyFailureFields(line: string): ServerLogFields {
  const status = /^\[strip-betas\] \S+ \S+ -> (\d{3}) /.exec(line);
  return status ? { status: Number(status[1]), reason: "http_status" } : { reason: "unreachable" };
}

/** Name and Node error code of a thrown value, when they have the expected shape. */
export function errorFields(error: unknown): Pick<ServerLogFields, "errorName" | "errorCode"> {
  const value = error as { name?: unknown; code?: unknown } | null;
  return {
    ...(typeof value?.name === "string" ? { errorName: value.name } : {}),
    ...(typeof value?.code === "string" ? { errorCode: value.code } : {}),
  };
}
