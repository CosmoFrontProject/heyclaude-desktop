import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { serverKey } from "../../../src/client/server-key";
import { ProcessRegistry } from "../../../src/client/process-registry";
import { CredentialReminder } from "./credential-reminder";
import { DraftStore } from "./drafts";
import { ConnectionLog, connectionLogFile } from "./remote/connection-log";
import { reportStateWarning, tightenStatePermissions, writePrivateAtomic } from "./state-files";
import { TranscriptStore } from "./transcript-store";

export const UNASSIGNED = "_unassigned";

function privateDirectory(dir: string) {
  try { mkdirSync(dir, { mode: 0o700 }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  if (!lstatSync(dir).isDirectory()) throw new Error("服务器空间目录无效");
  chmodSync(dir, 0o700);
  return dir;
}

export function spaceIds(root: string): string[] {
  const dir = path.join(root, "servers");
  if (!existsSync(dir)) return [];
  if (!lstatSync(dir).isDirectory()) throw new Error("服务器空间目录无效");
  return readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory())
    .map(e => e.name).filter(id => { try { return id === UNASSIGNED || !!serverKey(id); } catch { return false; } });
}

export function spacePaths(root: string, id: string) {
  if (id !== UNASSIGNED) serverKey(id);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const parent = privateDirectory(path.join(root, "servers"));
  const directory = path.join(parent, id);
  if (existsSync(directory) && !readdirSync(parent).includes(id)) throw new Error("服务器标识大小写冲突");
  privateDirectory(directory);
  for (const child of ["sessions", "exports", "logs"]) privateDirectory(path.join(directory, child));
  const file = (name: string) => path.join(directory, name);
  return { directory, sessions: file("sessions"), drafts: file("drafts.json"), schedules: file("schedules.json"),
    notifications: file("notifications.jsonl"), appNotifications: file("app-notifications.jsonl"),
    actions: file("file-actions.jsonl"), exports: file("exports"), log: connectionLogFile(directory),
    reminders: file("credential-reminders.json"), processes: file("processes.json") };
}

/** Issue #72 D: the folders atomic state writes leave temporaries in (see removeStaleTemporaries). Nothing is created. */
export function stateDirectories(root: string): string[] {
  let ids: string[] = [];
  try { ids = spaceIds(root); } catch { /* an invalid servers folder is reported elsewhere */ }
  return [root, path.join(root, "sessions"), path.join(root, "update"),
    ...ids.flatMap(id => [path.join(root, "servers", id), path.join(root, "servers", id, "sessions")])];
}

export class ServerSpace {
  readonly paths;
  readonly transcripts;
  readonly drafts;
  readonly log;
  readonly reminders;
  readonly processes;
  constructor(root: string, readonly id: string) {
    this.paths = spacePaths(root, id);
    for (const dir of [this.paths.directory, this.paths.sessions, this.paths.exports, path.dirname(this.paths.log)]) {
      tightenStatePermissions(dir, readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile()).map(e => path.join(dir, e.name)));
    }
    this.transcripts = new TranscriptStore(this.paths.sessions);
    this.drafts = new DraftStore({ file: this.paths.drafts });
    this.log = new ConnectionLog(this.paths.log);
    this.reminders = new CredentialReminder(this.paths.reminders);
    this.processes = new ProcessRegistry({ file: this.paths.processes, write: writePrivateAtomic });
  }
}

export async function reapSpaces(root: string, registry: (id: string) => Pick<ProcessRegistry, "reapPrevious">) {
  await Promise.all(spaceIds(root).map(async id => {
    try { await registry(id).reapPrevious(); }
    catch { reportStateWarning("processes:" + id, `无法读取空间 ${id} 的进程登记，请检查该目录的权限。`); }
  }));
}
