import { bypassTier } from "../../shared/peer-messages";
import type { Mode, PeerApproval } from "../../shared/types";
import { visibleControls } from "../../shared/visible-text";

const modes = { ask: "每次询问", acceptEdits: "自动编辑", auto: "Auto", bypass: "Bypass", plan: "计划" } as const;

export function peerModeName(mode: Mode, afterPlan?: Exclude<Mode, "plan">) {
  return mode === "plan" && afterPlan ? `计划（批准后回到${modes[afterPlan]}）` : modes[mode];
}

export function PeerApprovalDetails({ approval }: { approval: PeerApproval }) {
  const send = approval.action === "send";
  return <div className="peer-approval" style={{ minWidth: 0, overflowWrap: "anywhere" }}>
    <p><strong>{send ? "目标对话" : "新对话"} · {visibleControls(approval.title)}</strong></p>
    <p>工作目录 · {visibleControls(approval.workspace)}<br/>审批模式 · {peerModeName(approval.mode, approval.afterPlan)}</p>
    {send && bypassTier(approval.mode, approval.afterPlan) && <p className="badge deny" role="note"><strong>{approval.directToBypass ? "双方同属 Bypass 档，消息将直接送达。" : `${approval.mode === "plan" ? "对方批准计划后会回到 Bypass 模式" : "对方处于 Bypass 模式"}，消息会先停在对方那里，等你在那个对话里放行。`}</strong></p>}
    <div>{send ? "消息全文" : "交给它的任务"}</div>
    <pre className="request-input" style={{ maxHeight: "16em", overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{visibleControls(approval.text)}</pre>
    <p>{send ? "确认后这两个对话可以互相发消息，直到其中一个结束。" : "新对话会自己开始工作。启用跨对话消息时，两个对话可以互相发消息。"}</p>
  </div>;
}
