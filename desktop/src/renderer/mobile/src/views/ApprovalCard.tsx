import { useContext, useRef, useState } from "react";
import type { SessionSnapshot } from "../../../../shared/mobile-protocol";
import { TOOL_LABEL } from "../../../../shared/tool-labels";
import { visibleControls } from "../../../../shared/visible-text";
import { PermissionDetails, ReviewSession } from "../../../src/InteractionCard";
import { PeerApprovalDetails } from "../../../src/PeerApprovalDetails";
import { Diff } from "../../../src/ToolCard";
import { rememberScope } from "../../../src/presentation";
import { SessionActionsContext } from "../../../src/session-actions";
import { scheduleApprovalRows } from "../../../../shared/schedule-display";

type Tool = Extract<SessionSnapshot["items"][number], { kind: "tool" }>;
export function ApprovalCard({ item, onError }: { item: Tool; onError(e: unknown): void }) {
  const actions = useContext(SessionActionsContext);
  const key = useContext(ReviewSession);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const remember = !item.hardAsk && !item.scheduleApproval && !!item.permission?.suggestions?.length;
  async function decide(choice: "allow" | "deny" | "always") {
    if (lock.current || item.status !== "awaiting" || choice === "always" && !remember) return;
    lock.current = true;
    setBusy(true);
    try { await actions.decide(item.id, choice, key); }
    catch (e) { lock.current = false; setBusy(false); onError(e); }
  }
  return <article className="phone-approval">
    <strong>{TOOL_LABEL[item.name] ?? item.name}</strong>
    {item.input.description != null && <p>{visibleControls(String(item.input.description))}</p>}
    <PermissionDetails item={item}/>
    {item.peerApproval ? <PeerApprovalDetails approval={item.peerApproval} /> : <pre className="cmd">{visibleControls(typeof item.input.command === "string" ? item.input.command : JSON.stringify(item.input, null, 2))}</pre>}
    {item.scheduleApproval && <dl>{scheduleApprovalRows(item.scheduleApproval).map(row => <div key={row.label}>
      <dt>{row.label}</dt><dd>{row.changed && <del>{visibleControls(String(row.before ?? "无"))} → </del>}{visibleControls(String(row.after ?? row.before ?? "无"))}</dd></div>)}</dl>}
    {item.diff && <Diff text={item.diff}/>}
    {item.reason && <p className="why">{visibleControls(item.reason)}</p>}
    <div className="decision-row">
      <button className="danger" disabled={busy} onClick={() => decide("deny")}>拒绝</button>
      <span aria-hidden="true"/>
      <button className="primary" disabled={busy} onClick={() => decide("allow")}>允许</button>
    </div>
    {remember && <button className="link" aria-expanded={more} onClick={() => setMore(!more)}>更多</button>}
    {more && remember && <div><p>{rememberScope(item) ?? "适用范围由电脑上的本会话审批规则决定，硬规则仍需逐次确认。"}</p><button className="secondary" disabled={busy} onClick={() => decide("always")}>本会话都允许</button></div>}
  </article>;
}
