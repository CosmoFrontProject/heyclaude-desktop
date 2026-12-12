import { useContext, useRef, useState } from "react";
import { heldLabels, type HeldDecision, type HeldPeerItem } from "../../shared/peer-messages";
import { visibleControls } from "../../shared/visible-text";
import { ReviewSession } from "./InteractionCard";
import { peerModeName } from "./PeerApprovalDetails";

const bodyStyle = { maxHeight: "16em", overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere" } as const;

export function HeldPeerHistory({ item, phone }: { item: HeldPeerItem; phone?: boolean }) {
  return <details className="notice-msg"><summary>其他对话 · {visibleControls(item.from.title)} · {heldLabels[item.held]}
    {phone && item.held === "waiting" && " · 请在电脑上处理"}</summary>
    <pre style={bodyStyle}>{visibleControls(item.text)}</pre></details>;
}

export function HeldPeerCard({ item, bypass, plan, onError }: { item: HeldPeerItem; bypass: boolean; plan: boolean; onError(e: unknown): void }) {
  const localId = useContext(ReviewSession);
  const locked = useRef(false);
  const [sending, setSending] = useState(false);
  async function decide(choice: HeldDecision) {
    if (locked.current || !localId) return;
    locked.current = true;
    setSending(true);
    try { await window.heyclaude.decidePeerMessage(item.id, choice, localId); }
    catch (error) { locked.current = false; setSending(false); onError(error); }
  }
  return <article className="peer-approval">
    <strong>来自「{visibleControls(item.from.title)}」的消息</strong>
    <p>对方的模式 · {peerModeName(item.from.mode, item.from.afterPlan)}</p>
    <pre className="request-input" style={bodyStyle}>{visibleControls(item.text)}</pre>
    <p>{bypass ? plan ? "批准计划后，这个对话会回到 Bypass 模式。据此执行操作时不会再问你。" : "这个对话处于 Bypass 模式，放行后它据此做的操作不会再问你。" : "放行后，这个对话的 Claude 才会看到消息，并按自己的审批模式处理。"}</p>
    <div className="ask-actions"><button className="primary" disabled={!localId || sending} onClick={() => decide("release")}>放行</button>
      <button className="danger" disabled={!localId || sending} onClick={() => decide("drop")}>丢弃</button></div>
  </article>;
}
