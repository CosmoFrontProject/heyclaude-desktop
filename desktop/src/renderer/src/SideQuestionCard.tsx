// `/btw`: the side-question card above the composer, and the command's entry in the / menu. The card shows what the
// main process holds in memory for this session (SessionAux.side); it is never a row of the conversation.
import { SessionActionsContext } from "./session-actions";
import { useContext, useEffect, useState } from "react";
import type { SessionAux, SessionView, SideCard } from "../../shared/types";
import { SIDE_COMMAND_INFO } from "../../../../src/side-question";
import { Message } from "./Message";

/** The / menu's commands with `/btw` first, only where this live session's server answers side questions. */
export function withSideCommand(commands: SessionAux["commands"], view: Pick<SessionView, "live" | "aux">): SessionAux["commands"] {
  if (!view.live || view.aux?.sideQuestion !== true) return commands;
  // Claude Code's own entry of the same name, if it lists one, would send the question into the conversation.
  return [SIDE_COMMAND_INFO, ...(commands ?? []).filter((c) => c.name !== SIDE_COMMAND_INFO.name)];
}

/**
 * Where a side question's cost goes. The server gets no token count for it: Claude Code adds the request to the
 * session's running totals, which the next turn's line reports (and marks, see turnSideQuestionsText).
 */
export const SIDE_COST_NOTE = "这次请求的费用计入本会话，记在下一轮的用量里";
const SIDE_COST_TITLE = "旁路问题由本会话的 Claude Code 进程向模型多发一次请求（带着目前的对话，能用上提示缓存）。Claude Code 不单独报这次请求的 token 数，只加进会话累计，所以它显示在下一轮结束时的费用和 token 里。";

/**
 * The card: the question, “正在回答…”, then the answer (Markdown, as a reply is rendered), with 复制 and 关闭. Esc closes
 * it while the focus is inside it. It never takes the focus itself: the composer keeps it.
 */
export function SideQuestionCard({ card, localId, onError }: { card: SideCard; localId?: string; onError: (e: unknown) => void }) {
  const api = useContext(SessionActionsContext);
  const [copied, setCopied] = useState(false);
  useEffect(() => { if (copied) { const timer = setTimeout(() => setCopied(false), 1800); return () => clearTimeout(timer); } }, [copied]);
  useEffect(() => { setCopied(false); }, [card.id]);
  const close = () => { void api.dismissSide(localId).catch(onError); };
  return <section className={`side-question ${card.state}`} data-testid="side-question" aria-label="旁路问题" tabIndex={-1}
    onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } }}>
    <header>
      <span className="side-question-label">旁路快问 · 不进入对话上下文</span>
      {card.state === "done" && <button className="link" data-testid="side-question-copy"
        onClick={() => { void navigator.clipboard.writeText(card.answer).then(() => setCopied(true)).catch(onError); }}>{copied ? "已复制" : "复制"}</button>}
      <button className="link muted" data-testid="side-question-close" onClick={close}>关闭</button>
    </header>
    <p className="side-question-text" data-testid="side-question-text">{card.question}</p>
    <div className="side-question-answer" data-testid="side-question-answer">
      {card.state === "error" ? <p className="side-question-error" role="status">{card.error}</p>
        : card.answer ? <Message text={card.answer} tools={false} onError={onError} /> : null}
      {card.state === "answering" && <p className="side-question-wait" role="status">正在回答…</p>}
    </div>
    {card.state === "done" && <footer title={SIDE_COST_TITLE}>{SIDE_COST_NOTE}</footer>}
  </section>;
}
