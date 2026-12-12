import { randomUUID } from "node:crypto";
import type { HeldDecision, HeldPeerItem, PeerSender } from "../shared/peer-messages";
import { peerEvent } from "./session-peers";

/** Held bodies live outside the SDK event queue, even while unrelated turns are running. */
export class PeerInbox {
  private waiting = new Map<string, HeldPeerItem>();
  get pending() { return this.waiting.size > 0; }

  hold(from: PeerSender, text: string): HeldPeerItem {
    if (this.waiting.size >= 20) throw new Error("对方已有 20 条消息在等用户处理，请稍后再试");
    const item: HeldPeerItem = { kind: "event", source: "session", id: randomUUID(), text, from, held: "waiting" };
    this.waiting.set(item.id, item);
    return item;
  }

  decide(id: string, decision: HeldDecision, deliver: (text: string) => void): HeldPeerItem {
    const item = this.waiting.get(id);
    if (!item) throw new Error("这条消息已处理或已失效");
    if (decision === "release") deliver(peerEvent("message", item.from, item.text));
    this.waiting.delete(id);
    return { ...item, held: decision === "release" ? "released" : "dropped" };
  }

  expire() {
    const items = [...this.waiting.values()].map(item => ({ ...item, held: "expired" as const }));
    this.waiting.clear();
    return items;
  }
}
