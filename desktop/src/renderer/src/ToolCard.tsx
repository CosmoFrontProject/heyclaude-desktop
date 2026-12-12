import { SessionActionsContext } from "./session-actions";
import { useContext, useEffect, useRef, useState } from "react";
import type { DecidedBy, ToolItem } from "../../shared/types";
import { ReviewSession, PermissionDetails, PlanCard, QuestionCard, TodoUpdate } from "./InteractionCard";
import { hasAwaitingTool, type ToolGroup, cleanAgentResult } from "./toolGroups";
import { scheduleApprovalLabels, scheduleApprovalRows } from "../../shared/schedule-display";
import { CallDuration } from "./CallDuration";
import { diffCounts, callTimeLine, canStopCommand, jsonSummary, rememberScope, STOP_AFTER_MS } from "./presentation";
import { useRevealed } from "./find";
import { TOOL_LABEL } from "../../shared/tool-labels";
import { visibleControls } from "../../shared/visible-text";

import { PeerApprovalDetails } from "./PeerApprovalDetails";
import { ToolThumbnail } from "./ToolThumbnail";

const LABEL = TOOL_LABEL;
const BY: Record<DecidedBy, string> = {
  readonly: "只读", mode: "自动编辑", rule: "本机规则", user: "你已允许", session: "本会话允许", server: "服务器端", native: "Claude Code 放行",
};

function brief(item: ToolItem): string {
  const i = item.input as Record<string, any>;
  if (item.peerApproval) return item.peerApproval.title;
  if (item.name === "bash" || item.name === "monitor") return String(i.command ?? "").split("\n")[0];
  if (item.name === "enter_worktree") return String(i.name ?? "");
  if (item.name === "exit_worktree") return i.keep ? "保留工作树" : i.discard ? "丢弃修改并移除" : "移除干净工作树";
  if (item.name === "edit_file" && Array.isArray(i.edits)) return `${i.path ?? ""} · ${i.edits.length} 处修改`;
  if (item.name === "notebook_edit") return `${i.path ?? ""} · 单元格 ${i.cell_id ?? i.cell_index ?? "末尾"} · ${({ replace: "替换", insert: "插入", delete: "删除" } as Record<string, string>)[String(i.edit_mode)] ?? ""}`;
  if (item.name === "lsp") return `${({ definition: "定义", references: "引用", hover: "悬浮信息", document_symbols: "文档符号", workspace_symbols: "工作区符号", diagnostics: "诊断" } as Record<string, string>)[String(i.operation)] ?? "查询"} · ${i.path ?? i.query ?? ""}`;
  if (item.name === "web_search") return String(i.query ?? "");
  if (item.name === "task_output" || item.name === "task_stop") return String(i.id ?? "");
  if (item.name === "schedule_wakeup") return `${Math.round(Number(i.delay_seconds) / 60) || "<1"} 分钟后 · ${i.reason ?? ""}`;
  if (item.name === "notify_user" || item.name === "schedule_task") return String(i.title ?? "");
  if (item.name === "update_scheduled_task" || item.name === "delete_scheduled_task") return String(i.title ?? i.id ?? "");
  if (item.name === "web_fetch" || item.name === "preview_open") return String(i.url ?? "");
  if (item.name === "window_screenshot") return item.capture?.title ?? String(i.title ?? "");
  if (item.name === "preview_eval") return String(i.expression ?? "").split("\n")[0];
  if (item.name === "preview_input") return Array.isArray(i.actions) ? i.actions.map((a: { type?: unknown }) => INPUT_ACTION[String(a?.type)] ?? String(a?.type)).join(" → ") : "";
  if (item.name.startsWith("preview_")) return "";
  if (item.name === "glob" || item.name === "grep") return `${i.pattern ?? ""}${i.path ? `  ·  ${i.path}` : ""}`;
  return String(i.path ?? "");
}

const INPUT_ACTION: Record<string, string> = { click: "点击", move: "移动", mouse_down: "按下鼠标", mouse_up: "松开鼠标", scroll: "滚动", key: "按键", key_down: "按住键", key_up: "松开键",
  type: "输入文字", wait: "等待", reload: "刷新" };
const SCREENSHOT_TOOLS = new Set(["preview_open", "preview_screenshot", "preview_input", "window_screenshot"]);

/**
 * Local UI: the picture Claude was sent (or, on an approval card, is about to be sent). Fetched from the main process
 * when the card is open; it lives in memory only, so an old call shows just its size line.
 */
function ToolImage({ item, pending }: { item: ToolItem; pending: boolean }) {
  const api = useContext(SessionActionsContext);
  const [src, setSrc] = useState<string>();
  const [large, setLarge] = useState(false);
  useEffect(() => {
    let current = true;
    setSrc(undefined);
    void api.toolImage?.(item.id).then((url) => { if (current && typeof url === "string" && url.startsWith("data:image/")) setSrc(url); }).catch(() => {});
    return () => { current = false; };
  }, [api, item.id, item.status]);
  if (!src) return null;
  return <figure className={`tool-image${large ? " large" : ""}`} data-testid="tool-image">
    <button type="button" className="tool-image-toggle" aria-label={large ? "缩小截图" : "放大截图"} title={large ? "缩小" : "放大"} onClick={() => setLarge(!large)}><img alt="" src={src} /></button>
    <figcaption>{pending ? "批准后发给 Claude 的就是这张图" : "Claude 看到的画面"}</figcaption>
  </figure>;
}

function commandDescription(item: ToolItem) {
  return (item.name === "bash" || item.name === "monitor") && typeof item.input.description === "string" ? item.input.description.trim() : "";
}

export function toolSummary(item: ToolItem) {
  if (item.diff && (item.name === "edit_file" || item.name === "write_file")) return visibleControls(String(item.input.path ?? item.changedPath ?? ""));
  return visibleControls(commandDescription(item) || brief(item) || (item.result && jsonSummary(item.result)) || "").split("\n")[0];
}

export function DiffCount({ diff }: { diff: string }) {
  const { added, removed } = diffCounts(diff);
  return <span className="diff-count"><b>+{added}</b><i>−{removed}</i></span>;
}

type Presentation = "history" | "dock";
type Props = { item: ToolItem; tools?: ToolGroup[]; live: boolean; onError: (e: unknown) => void; presentation?: Presentation; showDuration?: boolean; showInput?: boolean };

export function ToolCard(props: Props) {
  const { item, live, onError, presentation } = props;
  if (presentation === "history" && (item.status === "awaiting" || item.name === "ask_user" || item.name === "exit_plan_mode")) return <HistoryCard {...props} />;
  if (item.name === "agent") return <AgentCard {...props} tools={props.tools ?? []} />;
  if (item.name === "todo") return <TodoUpdate item={item} live={live} showDuration={props.showDuration} />;
  if (item.name === "ask_user") return <QuestionCard item={item} live={live} onError={onError} />;
  if (item.name === "exit_plan_mode") return <PlanCard item={item} live={live} onError={onError} />;
  if (item.scheduleApproval) return <ScheduleCard {...props} />;
  return <ExecutionCard {...props} history={presentation === "history"} />;
}

function HistoryCard({ item, live, onError, showDuration, showInput }: Props) {
  const [userOpen, setOpen] = useState(false);
  const revealed = useRevealed(item.id);
  const open = userOpen || revealed;
  const awaiting = live && item.status === "awaiting";
  const title = item.name === "ask_user" ? "向你提问" : item.name === "exit_plan_mode" ? "工作计划" : LABEL[item.name] ?? "操作";
  return <section className={`tool call-row interaction-history ${awaiting ? "awaiting" : item.status}`}>
    <button className="tool-head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="tool-name">{title}</span>
      <span className="tool-brief">{item.peerApproval?.title ?? (awaiting ? "在输入框上方处理" : item.reason ?? (item.status === "done" ? "已完成" : "已结束"))}</span>
      <span className="row-chevron" aria-hidden="true">›</span>
      <CallDuration item={item} live={live} visible={open || !!showDuration} />
      {awaiting && <span className="badge user">需要确认</span>}
    </button>
    {open && <div className="history-details">
      {showInput && <StepInput item={item} />}
      <ToolCard item={item} live={false} onError={onError} />
    </div>}
  </section>;
}

function ScheduleCard({ item, live, onError, presentation, showDuration }: Props) {
  const approval = item.scheduleApproval!;
  const labels = scheduleApprovalLabels[approval.action];
  const awaiting = live && item.status === "awaiting";
  const [open, setOpen] = useState(false);
  const api = useContext(SessionActionsContext);
  const localId = useContext(ReviewSession);
  const [sending, setSending] = useState(false);
  const revealed = useRevealed(item.id);
  const expanded = open || awaiting || revealed;
  const rows = scheduleApprovalRows(approval);
  async function decide(decision: "allow" | "deny") {
    if (sending || !awaiting) return;
    setSending(true);
    try { await api.decide(item.id, decision, localId); }
    catch (e) { setSending(false); onError(e); }
  }
  return <section className={`tool schedule-card ${presentation === "history" ? "call-row" : ""} ${item.status}`} aria-label={labels.title}>
    <button className="tool-head" onClick={() => setOpen(!open)} aria-expanded={expanded}>
      {presentation !== "history" && <span className={`glyph ${item.status}`} aria-hidden="true">{glyph(item)}</span>}
      <span className="tool-name">{labels.title}</span>
      <span className="tool-brief">{approval.after?.title ?? approval.before?.title}</span>
      {presentation === "history" && <span className="row-chevron" aria-hidden="true">›</span>}
      {presentation === "history" && <CallDuration item={item} live={live} visible={expanded || !!showDuration} />}
      {awaiting ? <span className="badge user">需要确认</span> : <span className="badge muted" title={item.delivery?.note}>{item.delivery ? DELIVERY[item.delivery.state] : item.status === "done" ? "已完成" : item.status === "denied" ? "未执行" : item.status === "error" ? "未成功" : "处理中"}</span>}
    </button>
    {expanded && <div className="tool-body">
      <PermissionDetails item={item} />
      <div className="schedule-details">
        {approval.action === "delete" && <p className="schedule-delete-note">删除后不再触发，已开始的运行不会停止。</p>}
        <dl className="schedule-fields">
          {rows.map((row) => <div className={row.changed ? "changed" : ""} key={row.label}>
            <dt>{row.label}{row.changed && <span className="badge user">更改</span>}</dt>
            <dd>{row.changed ? <><del>{shown(row.before)}</del><ins>{shown(row.after)}</ins></> : shown(row.after ?? row.before)}</dd>
          </div>)}
        </dl>
      </div>
      {!awaiting && item.result && <Result text={item.result} />}
      {!awaiting && <DeliveryNote item={item} />}
      {awaiting && <>
        <div className="why">{item.reason ?? "请确认任务内容；到点时需要电脑保持唤醒。"}</div>
        <div className="ask-actions">
          <button data-testid="approval-allow" className={approval.action === "delete" ? "danger" : "primary"} disabled={sending} onClick={() => decide("allow")}>{labels.confirm}</button>
          <button data-testid="approval-deny" className="secondary" disabled={sending} onClick={() => decide("deny")}>{labels.cancel}</button>
        </div>
      </>}
    </div>}
  </section>;
}

function AgentCard({ item, tools, live, onError, presentation, showDuration }: Props & { tools: ToolGroup[] }) {
  const [open, setOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const awaiting = live && hasAwaitingTool(tools);
  // Issue #20: find opens the card (and its call list) when it or a call inside holds a match.
  const revealed = useRevealed(item.id);
  const revealedTools = useRevealed(...flatIds(tools));
  const expanded = open || awaiting || revealed;
  const showTools = toolsOpen || awaiting || revealedTools;
  const timing = callTimeLine(item);
  const description = String(item.input.description || "未命名");
  const status = awaiting ? "需要确认" : item.status === "done" ? "已完成" : item.status === "error" || item.status === "denied" ? "已结束" : "运行中";
  return (
    <section className={`tool agent-card ${presentation === "history" ? "call-row" : ""} ${item.status} ${awaiting ? "awaiting" : ""}`} aria-label={`子任务：${description}`}>
      <button className="tool-head agent-head" onClick={() => setOpen(!open)} aria-expanded={expanded}>
        <span className="tool-name">子任务</span><span className="tool-brief">{description}</span>
        <span className="row-chevron" aria-hidden="true">›</span>
        {presentation === "history" && <CallDuration item={item} live={live} visible={expanded || !!showDuration} />}
        <span className={`badge ${awaiting ? "user" : "muted"}`}>{status}</span>
      </button>
      {expanded && <div className="agent-body">
        {item.input.subagent_type != null && <div className="why">类型：{String(item.input.subagent_type)}</div>}
        {timing && <div className="why call-times">{timing}</div>}
        <div className="agent-label">任务说明</div>
        <pre className="agent-prompt">{String(item.input.prompt ?? "未收到任务说明")}</pre>
        {tools.length > 0 && <div className="agent-tools">
          <button className="agent-tools-head" onClick={() => setToolsOpen(!toolsOpen)} aria-expanded={showTools}>
            工具调用（{tools.length}）<span>{showTools ? "收起" : "展开"}</span>
          </button>
          {showTools && <div className="agent-tools-list">
            {tools.map(({ item: tool, children }) => <ToolCard key={tool.id} item={tool} tools={children} showDuration live={live} onError={onError} presentation={presentation} />)}
          </div>}
        </div>}
        {item.result != null && (() => {
          const r = cleanAgentResult(item.result);
          return <><div className="agent-label">结果{r.meta && <span className="why"> · {r.meta}</span>}</div><pre className="agent-result">{r.text || "（子任务没有返回内容）"}</pre></>;
        })()}
      </div>}
    </section>
  );
}

function ExecutionCard({ item, live, onError, history, showDuration, showInput }: Props & { history: boolean }) {
  const awaiting = item.status === "awaiting" && live;
  const [open, setOpen] = useState(false);
  const api = useContext(SessionActionsContext);
  const localId = useContext(ReviewSession);
  const [sending, setSending] = useState(false);
  const revealed = useRevealed(item.id);
  const expanded = open || awaiting || revealed;
  const stoppable = useStoppable(item, live);
  const canRemember = !!item.permission?.suggestions?.length && !item.hardAsk;
  const scope = canRemember ? rememberScope(item) : undefined;
  const decide = async (d: "allow" | "deny" | "always") => {
    if (!awaiting || sending || d === "always" && !canRemember) return;
    setSending(true);
    try { await api.decide(item.id, d, localId); } catch (error) { setSending(false); onError(error); }
  };
  const commandTool = item.name === "bash" || item.name === "monitor";
  const description = history ? commandDescription(item) : "";
  const cmd = commandTool ? String((item.input as any).command ?? "") : "";
  const summary = !history && item.result ? jsonSummary(item.result) : undefined;
  const timing = callTimeLine(item);

  return (
    <div className={`tool ${history ? "call-row" : ""} ${item.status} ${awaiting ? "awaiting" : ""}`}>
      <div className="call-line">
        <button className="tool-head" onClick={() => setOpen(!open)} aria-expanded={expanded} title={history ? visibleControls(cmd || brief(item) || "") : undefined}>
          {history ? <>
            {!description && <span className="tool-name">{LABEL[item.name] ?? item.name}</span>}
            <span className={`tool-brief${description ? " description" : ""}`}>{toolSummary(item)}</span>
            {item.diff && (item.name === "edit_file" || item.name === "write_file") && <DiffCount diff={item.diff} />}
            <CallDuration item={item} live={live} visible={expanded || !!showDuration} />
            <span className="row-chevron" aria-hidden="true">›</span>
            {(item.status === "running" || item.status === "pending") && <span className="running-state">进行中</span>}
            {item.status === "error" && !item.stoppedByUser && <span className="badge deny">未成功</span>}
            {item.name === "read_file" && item.resultImages?.length && typeof item.input.path === "string" ?
              <ToolThumbnail path={item.input.path} /> : null}
          </> : <>
            <span className={`glyph ${item.status}`}>{glyph(item)}</span>
            <span className="tool-name">{LABEL[item.name] ?? item.name}</span>
            <code className="tool-brief">{visibleControls(item.peerApproval?.title ?? summary ?? brief(item) ?? "")}</code>
          </>}
          <span className="tool-meta">
            {item.name === "bash" && (item.input as any).run_in_background && <span className="badge muted">后台</span>}
            {item.undone && <span className="badge muted">已撤销</span>}
            {item.stoppedByUser && <span className="badge muted" data-testid="stopped-badge">已终止</span>}
            {item.delivery && <span className="badge muted" data-testid="delivery-badge" title={item.delivery.note}>{DELIVERY[item.delivery.state]}</span>}
            {item.status === "denied" && !item.delivery && <span className="badge deny">已拒绝</span>}
            {item.decidedBy && item.status !== "denied" && item.decidedBy !== "readonly" && <span className={`badge ${item.decidedBy}`} title={item.reason}>{BY[item.decidedBy]}</span>}
            {item.status === "pending" && item.reason && <span className="badge muted">{item.reason}</span>}
          </span>
        </button>
        {stoppable && <StopCommandButton id={item.id} onError={onError} />}
      </div>

      {expanded && (
        <div className="tool-body">
          {awaiting && (
            <div className="ask">
              <div className="ask-title">{item.hardAsk && item.name === "preview_open" && !!item.reason?.includes("不再询问") ? "需要你确认" : item.hardAsk ? "需要逐次确认" : item.permission && item.decidedBy !== "rule" ? "Claude Code 请求确认" : "需要你确认"}{item.reason && item.reason !== item.permission?.reason ? `：${item.reason}` : ""}</div>
            </div>
          )}
          <PermissionDetails item={item} />
          {showInput && <StepInput item={item} />}
          {cmd && !showInput && <pre className="cmd">{visibleControls(cmd)}</pre>}
          {item.peerApproval && <PeerApprovalDetails approval={item.peerApproval} />}
          {awaiting && !item.peerApproval && item.name !== "bash" && item.name !== "notify_user" && <pre className="request-input">{visibleControls(item.name === "web_fetch" ? String(item.input.url ?? "") : JSON.stringify(item.input, null, 2))}</pre>}
          {timing && <div className="why call-times" data-testid="call-times">{timing}</div>}
          {item.diff ? <Diff text={item.diff} /> : null}
          {awaiting && item.name === "window_screenshot" && item.capture && <div className="why" data-testid="capture-title">窗口：{visibleControls(item.capture.title)}{item.capture.matches > 1 ? `（有 ${item.capture.matches} 个窗口的标题匹配，截的是最前面的一个）` : ""}</div>}
          {SCREENSHOT_TOOLS.has(item.name) && (awaiting ? !!item.capture : item.status === "done" || item.status === "error") && <ToolImage item={item} pending={awaiting} />}
          {item.name === "notify_user" && <div className="notification-preview"><strong>{visibleControls(String(item.input.title ?? ""))}</strong><p>{visibleControls(String(item.input.body ?? ""))}</p></div>}
          {!awaiting && <ExecutionOutput item={item} />}
          {!awaiting && item.reason && item.decidedBy && item.decidedBy !== "readonly" && !(item.delivery?.state === "cancelled" && item.status === "denied") && <div className="why">{item.status === "denied" ? "未执行" : BY[item.decidedBy]}：{item.reason}</div>}
          {!awaiting && <DeliveryNote item={item} />}
          {awaiting && (
            <div className="ask-actions">
              {/* No autofocus: a stray Enter or Space typed elsewhere must never approve anything. */}
              <button data-testid="approval-allow" className="primary" disabled={sending} onClick={() => decide("allow")}>允许</button>
              {canRemember && <button data-testid="approval-always" className="secondary" disabled={sending} title={scope} onClick={() => decide("always")}>本会话都允许</button>}
              <button data-testid="approval-deny" className="danger" disabled={sending} onClick={() => decide("deny")}>拒绝</button>
              {canRemember && scope && <span className="remember-scope" data-testid="remember-scope">“本会话都允许”的{scope}</span>}
            </div>
          )}
        </div>
      )}

      {api.undo && item.canUndo && live && !item.undone && (
        <button className="undo" onClick={() => api.undo!(item.id).catch(onError)} title="把文件恢复到这次修改之前">↶ 撤销</button>
      )}
    </div>
  );
}

function StepInput({ item }: { item: ToolItem }) {
  return <details className="step-input" open><summary>输入参数</summary>
    <pre className="request-input">{visibleControls(JSON.stringify(item.input, null, 2))}</pre></details>;
}

function flatIds(tools: ToolGroup[]): string[] {
  return tools.flatMap(({ item, children }) => [item.id, ...flatIds(children)]);
}

/** Issue #20: true once a live foreground command has run for a few seconds. */
export function useStoppable(item: ToolItem, live: boolean): boolean {
  const [now, setNow] = useState(Date.now());
  const eligible = live && item.name === "bash" && item.status === "running" && !item.input.run_in_background && item.startedAt !== undefined;
  useEffect(() => {
    if (!eligible) return;
    const wait = item.startedAt! + STOP_AFTER_MS - Date.now();
    if (wait <= 0) return;
    const timer = setTimeout(() => setNow(Date.now()), wait + 20);
    return () => clearTimeout(timer);
  }, [eligible, item.startedAt]);
  return eligible && canStopCommand(item, Math.max(now, Date.now()));
}

export function StopCommandButton({ id, onError }: { id: string; onError: (e: unknown) => void }) {
  const api = useContext(SessionActionsContext);
  const [sent, setSent] = useState(false);
  return <button className="stop-command" data-testid="stop-command" disabled={sent} title="只停这一条命令，Claude 会接着做别的"
    onClick={() => { setSent(true); void api.stopCommand(id).catch((e) => { setSent(false); onError(e); }); }}>{sent ? "正在终止…" : "终止"}</button>;
}

/** Kept separate so only an expanded call mounts and scrolls the live output. */
export function ExecutionOutput({ item }: { item: ToolItem }) {
  const output = useRef<HTMLPreElement>(null);
  const running = item.status === "running" && item.name === "bash" && !item.input.run_in_background;
  useEffect(() => {
    if (running && output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [running, item.liveOutput]);
  if (running) return item.liveOutput ? <div className="live-command-output">
    <div className="live-output-label">实时输出<span>最近输出</span></div>
    <pre ref={output} className="live-output" data-testid="command-live-output" aria-label="命令实时输出">{item.liveOutput}</pre>
  </div> : null;
  return <>
    {item.resultImages?.map((image, index) => <div className="image-result" key={index}>
      图片{image.width && image.height ? ` ${image.width}×${image.height}` : ""}<span>{image.mimeType}</span>
    </div>)}
    {item.result && <Result text={item.result} />}
  </>;
}

const DELIVERY = { cancelled: "已取消", undelivered: "未送达" } as const;

/** One quiet line: the server stopped waiting, so what the row shows may differ from what Claude knows. */
function DeliveryNote({ item }: { item: ToolItem }) {
  if (!item.delivery) return null;
  return <div className="why" data-testid="delivery-note">{DELIVERY[item.delivery.state]}：{item.delivery.note}</div>;
}

function glyph(item: ToolItem) {
  switch (item.status) {
    case "pending": case "running": return "◌";
    case "awaiting": return "?";
    case "done": return "✓";
    case "error": return "✗";
    case "denied": return "⊘";
  }
}

function Result({ text }: { text: string }) {
  const summary = jsonSummary(text);
  return summary ? <div className="json-result"><p>{summary}</p><details><summary>原始 JSON</summary><pre className="result">{text}</pre></details></div> : <pre className="result">{text}</pre>;
}

/** Issue #72 C: a value on an approval card, with control characters spelled out. */
const shown = (value: unknown) => typeof value === "string" ? visibleControls(value) : value as string | undefined;

export function Diff({ text }: { text: string }) {
  const lines = text.split("\n").filter((l, i, a) => !(i === a.length - 1 && l === ""));
  return (
    <pre className="diff">
      {lines.map((l, i) => (
        <div key={i} className={l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : l.startsWith("@@") ? "hunk" : l.startsWith("\\") ? "hunk" : ""}>{visibleControls(l) || " "}</div>
      ))}
    </pre>
  );
}
