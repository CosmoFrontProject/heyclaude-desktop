import fs from "node:fs";
import path from "node:path";

/**
 * Local connection log (issue #12, item 3). One JSON object per line, owner-only (dir 0700, files 0600),
 * size-capped by rotating to `<file>.1`. Callers record steps, exit codes and ssh's own stderr only:
 * never remote script stdout (the token script prints the token there), stdin payloads, headers or message text.
 * `kind` separates sources: "ssh" (RemoteManager) and "session" (each LiveSession's WebSocket, issue #22).
 * Lines are capped at CONNECTION_LOG_LINE_MAX bytes.
 */
export type ConnectionLogKind = "ssh" | "session";
export type ConnectionLogValue = string | number | boolean | null | undefined;
export interface ConnectionLogRecord { connection?: string; event: string; [field: string]: ConnectionLogValue }

export const CONNECTION_LOG_MAX_BYTES = 1024 * 1024;
const FIELD_MAX = 2000;
/** Issue #22: no line is longer than this; longer string fields are cut further first, then dropped. */
export const CONNECTION_LOG_LINE_MAX = 4096;

export function connectionLogFile(dataDir: string): string { return path.join(dataDir, "logs", "connection.log"); }

/** Defense in depth: even ssh stderr should never carry secrets, but scrub the shapes we know before writing. */
export function redactLogText(text: string, max = FIELD_MAX): string {
  let value = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ")
    .replace(/(bearer\s+)\S+/gi, "$1[已隐去]")
    .replace(/sk-ant-[\w-]+/gi, "[已隐去]")
    .replace(/\b(token|secret|password|apikey|api_key|code)=\S+/gi, "$1=[已隐去]")
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, "[已隐去]")
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/g, "$1?[已隐去]");
  if (value.length > max) value = `${value.slice(0, max)}…（已截断）`;
  return value;
}

/**
 * Issue #22: "打开日志文件夹" in the settings. The folder is created owner-only if missing; tests record the request
 * instead of opening anything.
 */
export async function openLogFolder(log: ConnectionLog, open: (dir: string) => Promise<string> | string): Promise<string> {
  const dir = path.dirname(log.file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("日志文件夹不是普通目录，未打开");
  const failure = await open(dir);
  if (failure) throw new Error(`未能打开日志文件夹：${failure}`);
  return dir;
}

export class ConnectionLog {
  constructor(readonly file: string, private readonly maxBytes = CONNECTION_LOG_MAX_BYTES) {}

  /** Never throws: a full disk or a tampered log directory must not break connecting. */
  write(kind: ConnectionLogKind, record: ConnectionLogRecord): void {
    try {
      const entry: Record<string, string | number | boolean | null> = { time: new Date().toISOString(), kind };
      for (const [key, value] of Object.entries(record)) {
        if (value === undefined || !/^[A-Za-z][\w-]{0,40}$/.test(key) || key === "time" || key === "kind") continue;
        entry[key] = typeof value === "string" ? redactLogText(value) : typeof value === "number" && !Number.isFinite(value) ? null : value;
      }
      let line = `${JSON.stringify(entry)}\n`;
      if (Buffer.byteLength(line) > CONNECTION_LOG_LINE_MAX) {
        for (const [key, value] of Object.entries(entry)) if (typeof value === "string" && key !== "time" && key !== "kind" && key !== "event") entry[key] = redactLogText(value, 200);
        line = `${JSON.stringify(entry)}\n`;
      }
      if (Buffer.byteLength(line) > CONNECTION_LOG_LINE_MAX) line = `${JSON.stringify({ time: entry.time, kind, event: redactLogText(String(record.event), 40), truncated: true })}\n`;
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
