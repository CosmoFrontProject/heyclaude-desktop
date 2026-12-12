// Issue #87: the background commands and monitors of a conversation, kept in its record so the 后台 panel still lists
// them (with the end of their output) after a reconnect or a restart.
import type { TaskRecord } from "./types";

/** How many records a conversation keeps (the latest), and how much of each output's end. */
export const TASK_RECORDS_MAX = 50;
export const TASK_TAIL_MAX_CHARS = 6000;

export const taskKey = (t: Pick<TaskRecord, "id" | "startedAt" | "key">) => t.key ?? `${t.id}@${t.startedAt}`;

export function clipTail(text: string): string {
  if (text.length <= TASK_TAIL_MAX_CHARS) return text;
  const cut = text.slice(-TASK_TAIL_MAX_CHARS);
  return "…" + cut.slice(cut.indexOf("\n") + 1);
}

/** Records as a saved conversation shows them: from an earlier connection; one still running then has no known end. */
export function restoredTasks(value: unknown): TaskRecord[] {
  if (!Array.isArray(value)) return [];
  const out: TaskRecord[] = [];
  for (const t of value.slice(-TASK_RECORDS_MAX)) {
    if (!t || typeof t !== "object") continue;
    const r = t as Record<string, unknown>;
    if (typeof r.id !== "string" || (r.kind !== "bash" && r.kind !== "monitor") || typeof r.command !== "string" || typeof r.startedAt !== "number"
      || !["running", "exited", "stopped"].includes(r.status as string)) continue;
    const running = r.status === "running";
    out.push({
      id: r.id, kind: r.kind, command: r.command, startedAt: r.startedAt, key: typeof r.key === "string" ? r.key : `${r.id}@${r.startedAt}`,
      status: running ? "stopped" : r.status as TaskRecord["status"], previous: true,
      ...(running || r.unknown === true ? { unknown: true } : {}),
      ...(typeof r.description === "string" ? { description: r.description } : {}),
      ...(typeof r.code === "number" || r.code === null ? { code: r.code as number | null } : {}),
      ...(typeof r.endedAt === "number" ? { endedAt: r.endedAt } : {}),
      ...(typeof r.events === "number" ? { events: r.events } : {}),
      ...(typeof r.tail === "string" ? { tail: clipTail(r.tail) } : {}),
    });
  }
  return out;
}
