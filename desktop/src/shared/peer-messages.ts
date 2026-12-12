import type { ChatItem, Mode } from "./types";

export const heldLabels = { waiting: "等待放行", released: "已放行", dropped: "已丢弃", expired: "未送达" } as const;
export type HeldStatus = keyof typeof heldLabels;
export type HeldDecision = "release" | "drop";
export interface PeerSender { id: string; title: string; mode: Mode; afterPlan?: Exclude<Mode, "plan"> }
export type HeldPeerItem = Extract<ChatItem, { kind: "event" }> & { source: "session"; held: HeldStatus; from: PeerSender };

export function isHeldPeerItem(item: ChatItem): item is HeldPeerItem {
  return item.kind === "event" && item.source === "session" && !!item.from && !!item.held;
}

export function bypassTier(mode: Mode, afterPlan?: Mode) {
  return mode === "bypass" || mode === "plan" && afterPlan === "bypass";
}

export function expireSavedPeerMessages(items: ChatItem[]) {
  for (const item of items) if (item?.kind === "event" && item.held === "waiting") item.held = "expired";
}
