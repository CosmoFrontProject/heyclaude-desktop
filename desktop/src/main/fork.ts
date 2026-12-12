// Issue #21: which part of a conversation a fork keeps. The server cuts Claude Code's native transcript before a user
// message the source received (the message's ID is its `uuid` there); this cuts the visible rows the same way.
import type { ChatItem, ForkKind, UserItem } from "../shared/types";

export interface ForkPlan {
  /** The rows the fork starts with: a copy of everything before the cut. */
  items: ChatItem[];
  /** The user message the fork is cut before; absent: the whole conversation. */
  beforeMessageId?: string;
  /** edit: the message's text, put back in the new composer. */
  draft?: string;
  /** edit: images of that message, which this computer did not keep (only their size and type). */
  droppedImages: number;
}

/** Only a message Claude Code took into a turn is in its transcript under the ID this app gave it. */
export const forkable = (item: ChatItem): item is UserItem => item.kind === "user" && item.delivery === "delivered";

/**
 * edit: everything before message `messageId` (编辑重发). branch: everything up to the end of that message's turn,
 * that is, before the next message Claude Code received (从这里分叉), or the whole conversation after the last one.
 * Messages that never reached Claude Code (cancelled, unconfirmed) are not copied: the fork's Claude never saw them.
 */
export function forkPlan(items: readonly ChatItem[], messageId: string, kind: ForkKind): ForkPlan {
  const index = items.findIndex((item) => item.kind === "user" && item.id === messageId);
  const message = items[index];
  if (index < 0 || !message || message.kind !== "user") throw new Error("找不到这条消息");
  if (!forkable(message)) throw new Error("这条消息没有确认送达 Claude Code，不能从这里分叉");
  if (kind === "edit" && message.continued) throw new Error("“继续”不是你写的消息，不能编辑重发");
  let cut = index;
  if (kind === "branch") {
    const next = items.findIndex((item, i) => i > index && forkable(item));
    cut = next < 0 ? items.length : next;
  }
  const kept = items.slice(0, cut).filter((item) => item.kind !== "user" || item.delivery === undefined || item.delivery === "delivered");
  return {
    items: structuredClone(kept).map((item) => item.kind === "tool" ? { ...item, canUndo: false, liveOutput: undefined } : item),
    ...(cut < items.length ? { beforeMessageId: items[cut].id } : {}),
    ...(kind === "edit" ? { draft: message.text } : {}),
    droppedImages: kind === "edit" ? message.images?.length ?? 0 : 0,
  };
}
