import { useEffect, useRef, useState } from "react";
import type { ForkKind } from "../../shared/types";
import { FORK_LIMITS } from "../../shared/fork-text";

const api = window.heyclaude;

const COPY: Record<ForkKind, { button: string; title: string; lede: string; confirm: string }> = {
  edit: { button: "编辑", title: "编辑重发", lede: "在新会话里从这条消息之前重新开始，原文会放回输入框，改好再发。", confirm: "编辑重发" },
  branch: { button: "分叉", title: "从这里分叉", lede: "新会话带着到这条消息的回答为止的对话，原会话不变。", confirm: "分叉" },
};

/**
 * Issue #21: 编辑重发 and 从这里分叉 under one of your messages. Each asks once in a small popover that says what a fork
 * does not carry over. Nothing here approves anything, and nothing is focused for you.
 */
export function ForkActions({ sessionId, origin, messageId, editable, onError, onNotice }: {
  origin?: string; sessionId: string; messageId: string; editable: boolean; onError: (e: unknown) => void; onNotice?: (message: string) => void;
}) {
  const [open, setOpen] = useState<ForkKind | null>(null);
  const [working, setWorking] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(null); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  const fork = (kind: ForkKind) => {
    setWorking(true);
    void api.forkSession(sessionId, messageId, kind, origin).then(({ droppedImages }) => {
      if (droppedImages) onNotice?.(`原消息里的 ${droppedImages} 张图片没有保存在本机，需要的话请重新粘贴。`);
    }).catch(onError).finally(() => { setWorking(false); setOpen(null); });
  };
  const kinds: ForkKind[] = editable ? ["edit", "branch"] : ["branch"];
  return <span className="fork-actions" ref={root} onKeyDown={(e) => { if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(null); } }}>
    {kinds.map((kind) => <button key={kind} className="message-copy" data-testid={`fork-${kind}`} aria-expanded={open === kind} aria-haspopup="dialog"
      title={COPY[kind].title} onClick={() => setOpen(open === kind ? null : kind)}>{COPY[kind].button}</button>)}
    {open && <div className="fork-popover" role="dialog" aria-label={COPY[open].title} data-testid="fork-popover">
      <strong>{COPY[open].title}</strong>
      <p>{COPY[open].lede}</p>
      <ul>{FORK_LIMITS.map((line) => <li key={line}>{line}</li>)}</ul>
      <div className="fork-popover-actions">
        <button className="secondary" onClick={() => setOpen(null)}>取消</button>
        <button className="primary" data-testid="fork-confirm" disabled={working} onClick={() => fork(open)}>{working ? "正在分叉…" : COPY[open].confirm}</button>
      </div>
    </div>}
  </span>;
}
