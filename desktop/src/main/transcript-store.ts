import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { expireSavedPeerMessages } from "../shared/peer-messages";
import path from "node:path";
import { resolveSessionConnection, sessionConnectionMeta } from "./session-connection";
import type { Connection, SavedSession, SessionMeta } from "../shared/types";
import { isObject, readStateFile, tightenStatePermissions, writePrivateAtomic } from "./state-files";
import { withArchived } from "../shared/session-archive";

const idOk = (id: string) => typeof id === "string" && /^[\w-]{8,64}$/.test(id);

/** Not a session file: session ids have 8–64 characters. */
export const INDEX_FILE = "index.json";
const INDEX_VERSION = 2;

export function sessionTitle(value: string): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 120) throw new Error("会话名称需要 1–120 个字符");
  return value.trim();
}

/** What the list needs from one session file, and which version of the file it came from. */
type IndexEntry = { meta: SessionMeta; serverIdentity?: string; mtimeMs: number; size: number };

function indexMetadata(saved: SavedSession) {
  return { meta: { ...saved.meta, ...(saved.connectionId !== undefined && { connectionId: saved.connectionId }) }, serverIdentity: saved.resume?.serverUrl };
}

function validMeta(meta: unknown, id: string): meta is SessionMeta {
  return isObject(meta) && meta.id === id && typeof meta.title === "string" && typeof meta.workspace === "string"
    && typeof meta.createdAt === "number" && typeof meta.updatedAt === "number";
}

/**
 * Saved conversations, one file each. Issue #19: the sidebar list reads only `index.json` (each session's `meta`, plus
 * the size and modification time of the file it came from), kept in memory and written with the same 0600 atomic
 * write as the sessions. Each list still stats every file, so one written behind the index's back is read again; a
 * missing or damaged index is rebuilt from the session files. The index is derived data: losing it costs one full
 * read, never a conversation, so its writes are coalesced instead of following every save.
 */
export class TranscriptStore {
  private entries?: Map<string, IndexEntry>;
  private indexTimer?: NodeJS.Timeout;
  private indexDirty = false;
  private indexDelayMs: number;

  constructor(readonly directory: string, options: { indexDelayMs?: number } = {}) {
    this.indexDelayMs = options.indexDelayMs ?? 1000;
  }

  save(session: SavedSession) {
    if (!idOk(session.meta.id)) return;
    const file = path.join(this.directory, `${session.meta.id}.json`);
    writePrivateAtomic(file, JSON.stringify(session));
    this.remember(session, file);
  }

  load(id: string): SavedSession | null {
    if (!idOk(id)) return null;
    const file = path.join(this.directory, `${id}.json`);
    tightenStatePermissions(this.directory, [file]);
    return readStateFile(file, (data) => {
      const saved: unknown = JSON.parse(data.toString("utf8"));
      if (!isObject(saved) || !isObject(saved.meta) || saved.meta.id !== id || !Array.isArray(saved.items)) throw new Error("会话结构无效");
      expireSavedPeerMessages(saved.items);
      for (const item of saved.items) {
        if (item?.kind !== "tool") continue;
        if (item.decidedBy === "classifier") {
          item.decidedBy = "rule";
          if (item.reason === "本机判断中…") delete item.reason;
        }
        if (item.decidedBy === "rule" && typeof item.reason === "string") item.reason = item.reason.replace(/^本机判断：/, "");
      }
      return saved as SavedSession;
    }) ?? null;
  }

  list(connections?: Connection[]): SessionMeta[] {
    if (!existsSync(this.directory)) return [];
    const entries = this.index();
    const seen = new Set<string>();
    let changed = false;
    for (const name of readdirSync(this.directory)) {
      if (!name.endsWith(".json") || name === INDEX_FILE) continue;
      const id = name.slice(0, -5);
      if (!idOk(id)) continue;
      const file = path.join(this.directory, name);
      let stat;
      try { stat = statSync(file); } catch { continue; }
      if (!stat.isFile()) continue;
      seen.add(id);
      const known = entries.get(id);
      if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) continue;
      changed = true;
      const saved = this.load(id);
      if (saved?.meta && validMeta(saved.meta, id)) entries.set(id, { ...indexMetadata(saved), mtimeMs: stat.mtimeMs, size: stat.size });
      else entries.delete(id);
    }
    for (const id of [...entries.keys()]) if (!seen.has(id)) { entries.delete(id); changed = true; }
    if (changed) this.scheduleIndexWrite();
    return [...entries.values()].map(({ meta, serverIdentity }) => connections
      ? sessionConnectionMeta(meta, resolveSessionConnection(connections, meta.connectionId, serverIdentity, meta.connectionName)) : { ...meta }).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  rename(id: string, title: string) {
    const saved = this.load(id);
    if (!saved) throw new Error("找不到这个会话");
    saved.meta.title = sessionTitle(title);
    saved.meta.titleByUser = true;
    this.save(saved);
  }

  /** 归档或取消归档一个保存的会话。返回是否真的改了。 */
  setArchived(id: string, archived: boolean, now = Date.now()): boolean {
    const saved = this.load(id);
    if (!saved) throw new Error("找不到这个会话");
    if ((saved.meta.archivedAt !== undefined) === archived) return false;
    saved.meta = withArchived(saved.meta, archived, now);
    this.save(saved);
    return true;
  }

  delete(id: string) {
    if (!idOk(id)) throw new Error("会话编号无效");
    try { unlinkSync(path.join(this.directory, `${id}.json`)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (this.index().delete(id)) this.scheduleIndexWrite();
  }

  /** Write a pending index change now (before quitting). Never throws. */
  flushIndex() {
    clearTimeout(this.indexTimer);
    this.indexTimer = undefined;
    if (!this.indexDirty || !this.entries) return;
    this.indexDirty = false;
    const sessions = Object.fromEntries([...this.entries].map(([id, entry]) => [id, entry]));
    try { writePrivateAtomic(path.join(this.directory, INDEX_FILE), JSON.stringify({ version: INDEX_VERSION, sessions })); }
    catch (error) {
      // The next list stats every file anyway; a lost index only means reading them all once more.
      console.error(`未能写入会话索引（${(error as NodeJS.ErrnoException)?.code ?? "未知错误"}）`);
    }
  }

  private remember(session: SavedSession, file: string) {
    const id = session.meta.id;
    const entries = this.index();
    try {
      const stat = statSync(file);
      entries.set(id, { ...indexMetadata(session), mtimeMs: stat.mtimeMs, size: stat.size });
    } catch { entries.delete(id); }
    this.scheduleIndexWrite();
  }

  private scheduleIndexWrite() {
    this.indexDirty = true;
    if (this.indexTimer) return;
    this.indexTimer = setTimeout(() => this.flushIndex(), this.indexDelayMs);
    this.indexTimer.unref?.();
  }

  /** The in-memory index, loaded from `index.json` once. Anything unreadable in it is simply read from the sessions. */
  private index(): Map<string, IndexEntry> {
    if (this.entries) return this.entries;
    const entries = new Map<string, IndexEntry>();
    this.entries = entries;
    const file = path.join(this.directory, INDEX_FILE);
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(file, "utf8")); }
    catch (error) {
      // Never log the parse error itself: it can quote file content.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && existsSync(file)) console.error("会话索引读不出来，将从会话文件重建");
      return entries;
    }
    if (isObject(raw) && raw.version === 1) return entries; // rebuild once with identities for legacy sidebar rows
    if (!isObject(raw) || raw.version !== INDEX_VERSION || !isObject(raw.sessions)) { console.error("会话索引格式不对，将从会话文件重建"); return entries; }
    for (const [id, entry] of Object.entries(raw.sessions)) {
      if (!idOk(id) || !isObject(entry) || typeof entry.mtimeMs !== "number" || typeof entry.size !== "number" || !validMeta(entry.meta, id)) continue;
      entries.set(id, { meta: entry.meta, serverIdentity: typeof entry.serverIdentity === "string" ? entry.serverIdentity : undefined, mtimeMs: entry.mtimeMs, size: entry.size });
    }
    return entries;
  }
}
