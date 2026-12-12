import { createHash } from "node:crypto";
import path from "node:path";
import type { SessionMeta } from "../../shared/types";
import type { PluginSessions, StatusText } from "../../shared/plugins";
import { isObject } from "../state-files";

export const SCHEME = "heyclaude-plugin";
export function clean(text: string, limit: number) {
  return Array.from(text.replace(/[\p{Cc}\p{Cf}]/gu, "")).slice(0, limit).join("");
}
export function statusText(raw: unknown): StatusText | undefined {
  if (!isObject(raw) || typeof raw.text !== "string" || (raw.tone !== undefined && raw.tone !== "normal" && raw.tone !== "warn")) return;
  return { text: clean(raw.text, 40), tone: raw.tone ?? "normal" };
}

type LiveFields = { status: string; contextTokens?: number; lastTurnEndedAt?: number };
export function projectSessions(records: SessionMeta[], lookup: (id: string) => LiveFields | undefined): PluginSessions {
  return { sessions: records.map(meta => {
    const live = lookup(meta.id);
    const folder = path.win32.basename(meta.workspace.replace(/[\\/]+$/, ""));
    const label = meta.titleByUser && !/[\\/]/.test(meta.title) ? meta.title : folder;
    const id = /^[a-zA-Z0-9_.:-]{1,128}$/.test(meta.id) ? meta.id : createHash("sha256").update(meta.id).digest("hex");
    return { id, title: clean(label || "对话", 100), live: !!live && ["ready", "busy"].includes(live.status),
      status: meta.needsInput ? "waiting" : live?.status ?? "closed",
      ...(live?.lastTurnEndedAt === undefined ? {} : { lastTurnEndedAt: live.lastTurnEndedAt }),
      ...(live?.contextTokens === undefined ? {} : { contextTokens: live.contextTokens }) };
  }) };
}
