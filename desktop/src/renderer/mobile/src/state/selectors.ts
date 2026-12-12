import type { MobileServer, SessionSnapshot, SessionSummary } from "../../../../shared/mobile-protocol";
import { canContinueTurn } from "../../../src/presentation";
import type { View } from "./store";

export function groupSessions(servers: MobileServer[], sessions: SessionSummary[]) {
  return { needsInput: sessions.filter(s => s.needsInput).length, groups: servers.map(server => ({
    server, sessions: sessions.filter(s => s.serverId === server.id)
      .sort((a, b) => Number(!!b.needsInput) - Number(!!a.needsInput) || b.updatedAt - a.updatedAt),
  })) };
}
export function pendingInteractions(items: SessionSnapshot["items"], live: boolean) {
  return items.filter((item): item is Extract<typeof item, { kind: "tool" }> => live && item.kind === "tool" && item.status === "awaiting");
}
export function canSend(view: View) {
  const { live, status, resumable, aux } = view.snapshot;
  return !view.stale && aux.queueAhead === undefined && (live ? status === "ready" || status === "busy" && !!aux.queueMessages : !!resumable);
}
export function composerState(view: View, draft: string, images: number) {
  const { status, items, live } = view.snapshot;
  return { send: canSend(view) && (!!draft.trim() || images > 0), busy: live && status === "busy",
    resumeTurn: canSend(view) && live && status === "ready" && !draft.trim() && !images && canContinueTurn(items) };
}
