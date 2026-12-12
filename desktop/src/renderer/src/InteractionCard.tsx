import { CallDuration } from "./CallDuration";
import { SessionActionsContext } from "./session-actions";
import { createContext, useContext, useId, useState } from "react";
import { visibleControls } from "../../shared/visible-text";
import type { ChatItem, AskQuestion, QuestionAnswer, TodoItem, ToolItem } from "../../shared/types";
import { Icon } from "./Icon";
import { useRevealed } from "./find";
import { Message } from "./Message";

// The locally generated live-session ID binds a click to the card the user actually saw.
export const ReviewSession = createContext<string | undefined>(undefined);
type Props = { item: ToolItem; live: boolean; onError: (e: unknown) => void };

export function PermissionDetails({ item }: { item: ToolItem }) {
  const permission = item.permission;
  if (!permission?.title && !permission?.description && !permission?.reason) return null;
  return <div className="permission-details">
    {permission.title && <strong>{visibleControls(permission.title)}</strong>}
    {permission.description && <p>{visibleControls(permission.description)}</p>}
    {permission.reason && <p>{visibleControls(permission.reason)}</p>}
  </div>;
}

export function TodoPanel({ todos }: { todos: TodoItem[] }) {
  const statuses = { pending: "待处理", in_progress: "进行中", completed: "已完成" };
  return <section className="todo-panel" aria-label="任务清单">
    <ul className="todo-list">{todos.map((todo, i) => <li key={i} className={`todo-row ${todo.status}`}>
      <span className="todo-mark" role="img" aria-label={statuses[todo.status]} title={statuses[todo.status]}>
        {todo.status === "completed" && <Icon name="check" size={11} />}
      </span>
      <span className="todo-content">{todo.content}</span>
    </li>)}</ul>
  </section>;
}

export function TodoUpdate({ item, live = false, showDuration = false }: { item: ToolItem; live?: boolean; showDuration?: boolean }) {
  const todos = Array.isArray(item.input.todos) ? item.input.todos as TodoItem[] : [];
  const done = todos.filter((t) => t.status === "completed").length;
  const [open, setOpen] = useState(false);
  const revealed = useRevealed(item.id);
  return <section className={`tool call-row ${item.status}`}>
    <button className="tool-head" onClick={() => setOpen(!open)} aria-expanded={open || revealed}>
      <span className="tool-name">{item.status === "error" ? "任务清单更新失败" : "更新了任务清单"}</span>
      <span className="tool-brief">{done}/{todos.length}</span><CallDuration item={item} live={live} visible={showDuration || open || revealed} /><span className="row-chevron" aria-hidden="true">›</span>
    </button>
    {(open || revealed) && <TodoPanel todos={todos} />}
  </section>;
}

export function NextStepCard({ card, enabled, onError }: {
  card: Extract<ChatItem, { kind: "next_step" }>; enabled: boolean; onError: (e: unknown) => void;
}) {
  const api = useContext(SessionActionsContext);
  const localId = useContext(ReviewSession);
  const [hidden, setHidden] = useState(false);
  if (hidden) return null;
  return <section className="next-step" aria-label="下一步">
    <button className="next-step-close" aria-label="关闭这张卡片" onClick={() => setHidden(true)}>×</button>
    <p className="next-step-recap">{card.recap}</p>
    {card.ask && <p>{card.ask}</p>}
    {card.actions && <div className="ask-actions">{card.actions.map(({ label }, i) =>
      <button key={i} className={i === 0 ? "primary" : "secondary"} disabled={!enabled}
        onClick={() => api.sendNextStep(label, undefined, localId, card.id).catch(onError)}>{label}</button>)}</div>}
  </section>;
}

export function QuestionCard({ item, live, onError }: Props) {
  const formId = useId();
  const questions = Array.isArray(item.input.questions) ? item.input.questions as AskQuestion[] : [];
  const [hover, setHover] = useState<{ qi: number; oi: number }>();
  const [answers, setAnswers] = useState<QuestionAnswer[]>(() => questions.map(() => ({ selected: [], other: "" })));
  const api = useContext(SessionActionsContext);
  const localId = useContext(ReviewSession);
  const [sending, setSending] = useState(false);
  const awaiting = live && item.status === "awaiting";
  const complete = questions.length > 0 && answers.every((a) => a.selected.length > 0 || !!a.other?.trim());

  function choose(qi: number, oi: number) {
    setAnswers((prev) => prev.map((a, i) => {
      if (i !== qi) return a;
      if (!questions[qi].multiSelect) return { selected: [oi], other: "" };
      return { ...a, selected: a.selected.includes(oi) ? a.selected.filter((n) => n !== oi) : [...a.selected, oi] };
    }));
  }

  function other(qi: number, text: string) {
    setAnswers((prev) => prev.map((a, i) => i === qi
      ? { selected: !questions[qi].multiSelect && text.trim() ? [] : a.selected, other: text }
      : a));
  }

  async function submit() {
    if (!awaiting || sending || !complete) return;
    setSending(true);
    try { await api.answer(item.id, answers, localId); }
    catch (e) { setSending(false); onError(e); }
  }

  // “跳过” (issue #17) is not a choice: it leaves the question unanswered. Only offered when the server can send it.
  async function skip() {
    if (!awaiting || sending) return;
    setSending(true);
    try { await api.skipQuestion(item.id, localId); }
    catch (e) { setSending(false); onError(e); }
  }

  return (
    <section className={`tool interaction-card question-card ${awaiting ? "awaiting" : ""}`} aria-label="回答问题">
      <div className="interaction-heading">
        <span className="tool-name">{awaiting ? "需要你回答" : "向你提问"}</span>
        {!awaiting && <span className="badge muted">{item.status === "done" ? item.reason ?? "已回答" : item.status === "pending" ? "准备中" : item.status === "error" ? "问题无效" : "未回答"}</span>}
      </div>
      <div className="interaction-body">
        <PermissionDetails item={item} />
        {questions.map((q, qi) => {
          const hasPreview = awaiting && !q.multiSelect && q.options.some(o => o.preview);
          const index = hover?.qi === qi ? hover.oi : answers[qi]?.selected[0] ?? 0;
          const preview = hasPreview ? q.options[index]?.preview : undefined;
          return (
            <fieldset className="question-group" key={qi} disabled={!awaiting || sending}>
              <legend><span className="question-header">{q.header}</span>{q.question}</legend>
              {awaiting && <>
                {q.multiSelect && <p className="hint">可多选</p>}
                <div className={hasPreview ? "question-comparison" : undefined}>
                  <div className="question-options" onMouseLeave={() => setHover(undefined)}>
                    {q.options.map((o, oi) => <label key={oi} onMouseEnter={hasPreview ? () => setHover({ qi, oi }) : undefined} className={`question-option ${answers[qi]?.selected.includes(oi) ? "selected" : ""}`}>
                      <input type={q.multiSelect ? "checkbox" : "radio"} name={`${formId}-${qi}`} checked={answers[qi]?.selected.includes(oi) ?? false}
                        onChange={() => choose(qi, oi)} />
                      <span><span className="option-label">{o.label}</span>{o.description && <span className="option-description">{o.description}</span>}</span>
                    </label>)}
                  </div>
                  {hasPreview && <div className="option-preview" aria-label="选项预览">
                    {preview ? <Message text={preview} tools={false} /> : "此选项没有预览"}
                  </div>}
                </div>
                <label className="other-answer">其他
                  <textarea rows={2} value={answers[qi]?.other ?? ""} onChange={(e) => other(qi, e.target.value)} placeholder="也可以输入你的答案" />
                </label>
              </>}
            </fieldset>
          );
        })}
        {awaiting ? <div className="ask-actions"><button data-testid="approval-answer" className="primary" disabled={!complete || sending} onClick={submit}>{sending ? "提交中…" : "提交回答"}</button>
          {item.permission?.skippable && <button data-testid="question-skip" className="secondary" disabled={sending} onClick={skip}>跳过</button>}</div>
          : item.result && <div className="interaction-result">{item.result}</div>}
      </div>
    </section>
  );
}

export function PlanCard({ item, live, onError }: Props) {
  const [comment, setComment] = useState("");
  const api = useContext(SessionActionsContext);
  const localId = useContext(ReviewSession);
  const [sending, setSending] = useState(false);
  const awaiting = live && item.status === "awaiting";

  async function review(approved: boolean) {
    if (!awaiting || sending) return;
    setSending(true);
    try { await api.reviewPlan(item.id, approved, comment.trim() || undefined, localId); }
    catch (e) { setSending(false); onError(e); }
  }

  return (
    <section className={`tool interaction-card plan-card ${awaiting ? "awaiting" : ""}`} aria-label="审阅计划">
      <div className="interaction-heading">
        <span className="tool-name">{awaiting ? "请审阅计划" : "工作计划"}</span>
        {!awaiting && <span className="badge muted">{item.status === "pending" ? "准备中" : item.status === "error" ? "计划无效" : item.reason ?? "未批准"}</span>}
      </div>
      <div className="interaction-body">
        <PermissionDetails item={item} />
        <Message text={String(item.input.plan ?? "")} />
        {awaiting ? <>
          <label className="plan-comment">修改意见（可选）
            <textarea rows={2} value={comment} disabled={sending} onChange={(e) => setComment(e.target.value)} placeholder="希望调整哪些内容？" />
          </label>
          <div className="ask-actions">
            <button data-testid="approval-plan-allow" className="primary" disabled={sending} onClick={() => review(true)}>批准并开始</button>
            <button data-testid="approval-plan-revise" className="secondary" disabled={sending} onClick={() => review(false)}>继续修改</button>
          </div>
        </> : item.result && <div className="interaction-result">{item.result}</div>}
      </div>
    </section>
  );
}
