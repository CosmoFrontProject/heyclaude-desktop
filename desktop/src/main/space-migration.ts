// The journal contains routing and completed copy receipts only. No message or credential is logged.
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { Connection } from "../shared/types";
import { readScheduleFile } from "./scheduler";
import { reminderKey } from "./credential-reminder";
import { connectionIdentity, resolveSessionConnection, type ConnectionBinding } from "./session-connection";
import { spacePaths, UNASSIGNED } from "./server-space";
import { isObject, reportStateWarning, writePrivateAtomic } from "./state-files";
import { serverKey } from "../../../src/client/server-key";

export const LEGACY_BACKUP = "legacy-before-server-spaces";

// A destination the app rewrote is not trusted to parse; an unreadable one is treated as empty and replaced.
function parseObject(bytes: Buffer): Record<string, any> {
  try { const value = JSON.parse(bytes.toString()); return isObject(value) ? value : {}; } catch { return {}; }
}

function groupBy<T>(items: T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const group = groups.get(id);
    if (group) group.push(item); else groups.set(id, [item]);
  }
  return groups;
}

interface Journal { fallback: string; bindings: ConnectionBinding[]; owners: Record<string, string>; copied: string[]; complete?: boolean }

const LEGACY_FILES = ["drafts.json", "schedules.json", "notifications.jsonl", "app-notifications.jsonl", "file-actions.jsonl",
  "logs/connection.log", "logs/connection.log.1", "credential-reminders.json", "processes.json"];

/** Whether any file of the layout before server spaces is still in place (not yet moved to the backup folder). */
function legacyLeft(root: string): boolean {
  const present = (name: string) => !!fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
  const nonEmpty = (name: string) => { try { return fs.readdirSync(path.join(root, name)).length > 0; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ENOENT"; } };
  return LEGACY_FILES.some(present) || nonEmpty("sessions") || nonEmpty("exports")
    || fs.readdirSync(root).some(name => /^(?:drafts\.json|schedules\.json|credential-reminders\.json|processes\.json)\.(?:corrupt|unreadable)-/.test(name));
}

function readJournal(text: string): Journal {
  const value: unknown = JSON.parse(text);
  if (isObject(value) && value.complete === true) return value as Journal;
  if (!isObject(value) || typeof value.fallback !== "string" || !Array.isArray(value.bindings) || !isObject(value.owners) || !Array.isArray(value.copied)) {
    throw new Error("迁移记录结构无效");
  }
  return value as Journal;
}

export function migrateSpaces(root: string, connections: Connection[], selected: string, write = writePrivateAtomic): boolean {
  const marker = path.join(root, "server-migration.json");
  const staged = new Set<string>();
  let failed = false;
  const attempt = (fn: () => void) => { try { fn(); } catch { failed = true; } };
  try {
    let stored: Journal | undefined;
    if (fs.existsSync(marker)) {
      try { stored = readJournal(fs.readFileSync(marker, "utf8")); }
      catch (error) {
        // Issue #72 D: a damaged marker with nothing of the old layout left means the migration had finished (the old
        // files are moved away last): say so for good instead of warning at every launch. Otherwise keep warning.
        if (!legacyLeft(root)) { write(marker, JSON.stringify({ complete: true })); return true; }
        throw error;
      }
    }
    const journal: Journal = stored ?? { fallback: selected === UNASSIGNED ? UNASSIGNED : serverKey(selected), owners: {}, copied: [], bindings: connections.map(c => {
        const base = { id: c.id, name: c.name };
        return c.kind === "ssh" ? { ...base, kind: c.kind, host: c.host } : { ...base, kind: c.kind, serverUrl: c.serverUrl };
      }) };
    if (journal.complete === true) return true;
    const bindings = journal.bindings;
    const save = () => write(marker, JSON.stringify(journal));
    const fallback = journal.fallback === UNASSIGNED ? UNASSIGNED : serverKey(journal.fallback);
    const owners = new Map(Object.entries(journal.owners));
    const rememberOwner = (id: string, owner: string) => {
      const known = owners.get(id);
      owners.set(id, known !== undefined && known !== owner ? UNASSIGNED : owner);
    };
    const receipts = new Set(journal.copied);
    const cache = new Map<string, ReturnType<typeof spacePaths>>();
    const paths = (id: string) => {
      const known = cache.get(id);
      if (known) return known;
      const result = spacePaths(root, id);
      cache.set(id, result);
      return result;
    };
    save(); // freeze the original default even if the first source is unreadable
    const read = (file: string) => {
      if (!fs.lstatSync(file).isFile()) throw new Error("旧文件类型无效");
      return fs.readFileSync(file);
    };
    const names = (dir: string) => {
      if (!fs.existsSync(dir)) return [];
      if (!fs.lstatSync(dir).isDirectory()) throw new Error("旧目录类型无效");
      return fs.readdirSync(dir);
    };
    // The app keeps running on the new layout when a migration attempt fails, so a retry often finds files it has
    // written since. Structured state is merged (the newer destination wins); other files keep the destination and
    // the old copy goes to _unassigned/conflicts/. Nothing is ever overwritten with older data or dropped.
    const copy = (dest: string, data: Buffer | string, merge?: (current: Buffer, old: Buffer) => string | Buffer) => {
      const digest = createHash("sha256").update(data).digest("hex");
      const key = path.relative(root, dest) + ":" + digest;
      if (receipts.has(key)) return;
      if (fs.existsSync(dest)) {
        const current = read(dest), old = Buffer.from(data);
        if (!current.equals(old)) {
          if (merge) write(dest, merge(current, old));
          else {
            const side = path.join(paths(UNASSIGNED).directory, "conflicts", path.relative(path.join(root, "servers"), dest));
            fs.mkdirSync(path.dirname(side), { recursive: true, mode: 0o700 });
            if (!fs.existsSync(side) || !read(side).equals(old)) write(side, old);
          }
        }
      } else write(dest, data);
      journal.copied.push(key);
      save();
      receipts.add(key);
    };

    const sessions = path.join(root, "sessions");
    for (const name of names(sessions)) attempt(() => {
      const file = path.join(sessions, name);
      if (name === "index.json") { staged.add(file); return; } // derived entirely from the session files
      const bytes = read(file);
      let owner = UNASSIGNED;
      let s: any;
      try { s = JSON.parse(bytes.toString()); } catch { s = undefined; }
      const id = name.slice(0, -5);
      // A damaged session file is kept as it is among the unassigned history; it must not hold up the rest.
      if (/^[\w-]{8,64}\.json$/.test(name) && s?.meta?.id === id && Array.isArray(s.items)) {
        const bound = s.connectionId ?? s.meta.connectionId, identity = s.resume?.serverUrl;
        // Before #34 there was one server at a time; with a single connection, a session that names none came from it.
        owner = bound === undefined && identity === undefined && bindings.length === 1 ? bindings[0].id
          : resolveSessionConnection(bindings, bound, identity).profile?.id ?? UNASSIGNED;
        rememberOwner(id, owner);
        if (typeof s.meta.localId === "string") rememberOwner(s.meta.localId, owner);
        journal.owners = Object.fromEntries(owners);
      }
      copy(path.join(paths(owner).sessions, name), bytes);
      staged.add(file);
    });
    // A missing session mapping may be a temporarily unreadable file. Wait before routing dependent data.
    const missingOwners = failed;
    const prefixes = new Map<string, string>();
    for (const [sessionId, id] of owners) {
      const prefix = sessionId.slice(0, 8);
      const previous = prefixes.get(prefix);
      prefixes.set(prefix, previous !== undefined && previous !== id ? UNASSIGNED : id);
    }
    save();
    const migrate = (name: string, fn: (bytes: Buffer) => void) => attempt(() => {
      const file = path.join(root, name);
      if (path.dirname(file) !== root && fs.lstatSync(path.dirname(file), { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("旧目录类型无效");
      if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
      fn(read(file));
      staged.add(file);
    });
    migrate("drafts.json", bytes => {
      if (missingOwners) throw new Error("会话归属尚未确定");
      const data = JSON.parse(bytes.toString());
      if (!isObject(data.drafts)) throw new Error("旧草稿结构无效");
      for (const [id, pairs] of groupBy(Object.entries(data.drafts), ([id]) => owners.get(id) ?? UNASSIGNED)) {
        copy(paths(id).drafts, JSON.stringify({ drafts: Object.fromEntries(pairs) }), (current, old) =>
          JSON.stringify({ drafts: { ...JSON.parse(old.toString()).drafts, ...parseObject(current).drafts } }));
      }
    });
    migrate("schedules.json", bytes => {
      const data = readScheduleFile(bytes);
      const groups = groupBy(data.tasks as { connectionId?: string }[], t => t.connectionId === undefined ? fallback : serverKey(t.connectionId));
      for (const id of new Set([fallback, ...bindings.map(c => c.id), ...groups.keys()])) {
        const tasks = (groups.get(id) ?? []).map(task => ({ ...task, connectionId: id }));
        copy(paths(id).schedules, JSON.stringify({ tasks, prefs: data.prefs }), (current) => {
          let now: { tasks: unknown[]; prefs?: unknown } = { tasks: [] };
          try { now = readScheduleFile(current) as typeof now; } catch { /* unreadable: replaced */ }
          const known = new Set((now.tasks as { id?: string }[]).map(t => t.id));
          return JSON.stringify({ tasks: [...now.tasks, ...tasks.filter(t => !known.has((t as { id?: string }).id))], prefs: now.prefs ?? data.prefs });
        });
      }
    });
    for (const [name, field] of [["notifications.jsonl", "notifications"], ["app-notifications.jsonl", "appNotifications"],
      ["file-actions.jsonl", "actions"], ["logs/connection.log", "log"], ["logs/connection.log.1", "log"]] as const) {
      migrate(name, bytes => {
        if (missingOwners) throw new Error("会话归属尚未确定");
        const groups = new Map<string, string[]>();
        // Keep line endings and unparseable lines. A record without a known owner follows the old default.
        for (const line of new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes).match(/[^\n]*\n|[^\n]+$/g) ?? []) {
          let id = fallback;
          try {
            const entry = JSON.parse(line);
            const bound = owners.get(entry.sessionId);
            if (bound) id = bound;
            else if (typeof entry.connection === "string") id = serverKey(entry.connection);
            else {
              const server = typeof entry.server === "string" && resolveSessionConnection(bindings, undefined, entry.server).profile;
              id = server ? server.id : prefixes.get(entry.session) ?? fallback;
            }
          } catch { /* Keep the original line in the default space. */ }
          const lines = groups.get(id) ?? [];
          lines.push(line); groups.set(id, lines);
        }
        if (!groups.size) groups.set(fallback, []);
        for (const [id, lines] of groups) copy(paths(id)[field] + (name.endsWith(".1") ? ".1" : ""), lines.join(""),
          (current, old) => Buffer.concat([old, old.length && old[old.length - 1] !== 10 ? Buffer.from("\n") : Buffer.alloc(0), current]));
      });
    }
    migrate("credential-reminders.json", bytes => {
      const value = JSON.parse(bytes.toString());
      if (!isObject(value)) throw new Error("旧凭据提醒结构无效");
      const identities = groupBy(bindings, c => reminderKey(connectionIdentity(c)));
      const groups = groupBy(Object.entries(value), ([hash]) => {
        const matches = identities.get(hash);
        return matches?.length === 1 ? matches[0].id : fallback;
      });
      if (!groups.size) groups.set(fallback, []);
      for (const [id, entries] of groups) copy(paths(id).reminders, JSON.stringify(Object.fromEntries(entries)),
        (current, old) => JSON.stringify({ ...JSON.parse(old.toString()), ...parseObject(current) }));
    });
    migrate("processes.json", bytes => {
      const data = JSON.parse(bytes.toString());
      if (!isObject(data) || data.version !== 1 || !Array.isArray(data.groups) ||
          data.groups.some(g => !isObject(g) || !Number.isInteger(g.pid) || typeof g.started !== "string" ||
            !["command", "background", "lsp"].includes(g.kind))) throw new Error("旧进程登记结构无效");
      copy(paths(fallback).processes, bytes, (current) => {
        const now = parseObject(current);
        const groups = Array.isArray(now.groups) ? now.groups : [];
        const seen = new Set(groups.map((g: any) => `${g.pid}:${g.started}`));
        return JSON.stringify({ ...now, version: 1, groups: [...groups, ...data.groups.filter((g: any) => !seen.has(`${g.pid}:${g.started}`))] });
      });
    });
    // readStateFile may have set these private files aside on an earlier launch.
    for (const name of names(root)) {
      if (!/^(?:drafts\.json|schedules\.json|credential-reminders\.json|processes\.json)\.(?:corrupt|unreadable)-[\w.-]+$/.test(name)) continue;
      migrate(name, bytes => copy(path.join(paths(UNASSIGNED).directory, name), bytes));
    }
    for (const name of names(path.join(root, "exports"))) migrate(path.join("exports", name), bytes => copy(path.join(paths(fallback).exports, name), bytes));
    if (failed) throw new Error("部分旧文件尚未复制");
    // Keep the old layout instead of deleting it: the user can check and remove it later.
    const backup = path.join(root, LEGACY_BACKUP);
    for (const file of staged) {
      const target = path.join(backup, path.relative(root, file));
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.renameSync(file, target);
    }
    for (const dir of ["sessions", "exports", "logs"]) {
      const full = path.join(root, dir);
      if (fs.existsSync(full) && !names(full).length) fs.rmdirSync(full);
    }
    write(marker, JSON.stringify({ complete: true }));
    return true;
  } catch {
    reportStateWarning(marker, "本机数据迁移未完成。未迁完的旧文件已保留，下次启动会重试。请检查磁盘空间、文件权限及目标文件是否冲突。");
    return false;
  }
}
