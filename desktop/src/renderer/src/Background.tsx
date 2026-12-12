import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionAux, SessionView } from "../../shared/types";
import { TOOL_LABEL } from "../../shared/tool-labels";
import { visibleControls } from "../../shared/visible-text";
import { backgroundAgents, type BackgroundAgent } from "./background-agents";
import { Elapsed, useClock } from "./CallDuration";
import { formatLocalTime, stepCounts } from "./presentation";
import { ToolCard, toolSummary } from "./ToolCard";

const api = window.heyclaude;
type Task = SessionAux["tasks"][number];
type FinishedOutput = (taskId: string) => Promise<string>;

function AgentTime({ agent }: { agent: BackgroundAgent }) {
  return <Elapsed start={agent.call?.startedAt} end={agent.endedAt ?? agent.lastActivity} running={agent.running} approximate={!agent.running && agent.endedAt === undefined} />;
}

function WakeTime({ at }: { at: number }) {
  const now = useClock(15_000);
  return <span>{Math.max(1, Math.ceil((at - now) / 60_000))} 分钟后</span>;
}

function taskStatus(task: Task) {
  if (task.unknown) return "结果未知";
  return task.status === "running" ? "运行中" : task.status === "stopped" ? "已停止" : `已退出 · ${task.code ?? "—"}`;
}

/** Issue #87: a task of an earlier connection, or of a saved conversation: what its record kept. */
function RecordedOutput({ task }: { task: Task }) {
  return <>
    {task.unknown && <div className="output-note">会话关闭时它还在运行，随会话一起停止；之后的结果没有记录。</div>}
    {task.tail !== undefined
      ? <><div className="output-note">结束时记录的输出末尾（最多 40 行），完整输出已不保留</div><pre className="output-tail">{task.tail || "（没有输出）"}</pre></>
      : !task.unknown && <div className="output-note">没有记录输出。</div>}
  </>;
}

function AgentDetail({ agent, live, onBack, onError }: {
  agent: BackgroundAgent; live: boolean; onBack: () => void; onError: (e: unknown) => void;
}) {
  const [limit, setLimit] = useState(40);
  const { call, steps } = agent;
  const hidden = Math.max(0, steps.length - limit);
  const prompt = typeof call?.input.prompt === "string" ? call.input.prompt : agent.description;
  return <section className="background-pane agent-detail">
    <div className="background-head"><button className="link" onClick={onBack}>‹ 后台</button><span>{agent.status}</span><AgentTime agent={agent} /></div>
    <h3>{agent.description}</h3>
    <dl className="agent-fields">
      <dt>类型</dt><dd>{String(call?.input.subagent_type || "后台子任务")}</dd>
      <dt>开始</dt><dd>{call?.startedAt !== undefined ? formatLocalTime(call.startedAt) : "未记录"}</dd>
      {!agent.running && <><dt>结束</dt><dd>{agent.endedAt !== undefined ? formatLocalTime(agent.endedAt) : "未记录"}</dd>
        {agent.endedAt === undefined && agent.lastActivity !== undefined && <><dt>最后活动</dt><dd>{formatLocalTime(agent.lastActivity)}</dd></>}</>}
    </dl>
    <div className="agent-label">任务说明</div><pre className="agent-prompt">{prompt}</pre>
    <div className="agent-label">{steps.length ? `${steps.length} 步 · ${stepCounts(steps)}` : "还没有步骤"}</div>
    {hidden > 0 && <button className="link" onClick={() => setLimit(limit + Math.min(hidden, 40))}>显示更早的 {Math.min(hidden, 40)} 步</button>}
    <div className="agent-steps">{steps.slice(hidden).map(item =>
      <ToolCard key={item.id} item={item} presentation="history" showDuration showInput live={live && agent.running} onError={onError} />)}</div>
  </section>;
}

export function Background({ view, onError }: { view: SessionView; onError: (e: unknown) => void }) {
  const sessionId = view.meta!.id;
  const agents = useMemo(() => backgroundAgents(view.items, view.aux?.backgroundAgents), [view.items, view.aux?.backgroundAgents]);
  const tasks = view.aux?.tasks ?? [];
  const wakeup = view.aux?.wakeup;
  const [selected, select] = useState<string | null>(null);
  const [showEnded, setShowEnded] = useState(false);
  const [expandedTask, setExpandedTask] = useState<string | null>(null);
  const output = useRef(new Map<string, Promise<string>>());
  const finishedOutput = useCallback((id: string) => {
    const existing = output.current.get(id);
    if (existing) return existing;
    const read = api.taskOutput(sessionId, id).catch(error => {
      output.current.delete(id);
      throw error;
    });
    output.current.set(id, read);
    return read;
  }, [sessionId]);
  const detail = agents.find(a => a.id === selected);
  if (detail) return <AgentDetail key={detail.id} agent={detail} live={view.live} onBack={() => select(null)} onError={onError} />;

  const ended = [
    ...agents.filter(a => !a.running).map(agent => ({ kind: "agent" as const, agent, at: agent.endedAt ?? agent.lastActivity ?? agent.call?.startedAt ?? 0 })),
    ...tasks.filter(t => t.status !== "running").map(task => ({ kind: "task" as const, task, at: task.endedAt ?? task.startedAt })),
    // A record's own ID can repeat (a continued conversation numbers from bg1 again): rows go by its key.
  ].sort((a, b) => b.at - a.at);
  return <div className="background-pane">
    {!tasks.length && !wakeup && !agents.length && <div className="pane-empty">没有后台任务或预约唤醒</div>}
    {agents.filter(a => a.running).map(agent => {
      const last = agent.steps.at(-1);
      return <section className="background-task" key={agent.id} data-testid="background-agent">
        <button className="agent-overview" onClick={() => select(agent.id)}>
          <span className="background-head"><span className="dot busy" /><strong>后台子任务</strong><span>运行中</span><AgentTime agent={agent} /></span>
          <strong className="agent-description">{agent.description}</strong>
          {last && <span className="agent-current">{TOOL_LABEL[last.name] ?? last.name} {toolSummary(last)}</span>}
          <span className="agent-counts">{stepCounts(agent.steps) || "还没有步骤"} ›</span>
        </button>
        <div className="background-actions"><span>完成后 Claude 会自动接着回复</span>{view.live && <button className="link" data-testid="background-agent-stop" title="停止所有后台子任务（和停止按钮一样）" onClick={() => api.interrupt().catch(onError)}>停止</button>}</div>
      </section>;
    })}
    {wakeup && <section className="background-task wake"><div className="background-head"><strong>预约唤醒</strong><span>{formatLocalTime(wakeup.at)}</span></div><p>{wakeup.reason}</p><div className="background-actions"><WakeTime at={wakeup.at} />{view.live && <><button className="link" onClick={() => api.wakeNow(sessionId).catch(onError)}>现在唤醒</button><button className="link muted" onClick={() => api.cancelWakeup(sessionId).catch(onError)}>取消</button></>}</div></section>}
    {tasks.filter(t => t.status === "running").map(task => <section className="background-task" key={task.id}>
      <div className="background-head"><span className="dot busy" /><strong>{task.kind === "monitor" ? task.description || "监视器" : "后台命令"}</strong><span>运行中</span></div>
      <pre className="background-command">{task.command}</pre><div className="background-actions"><span title={formatLocalTime(task.startedAt)}><Elapsed start={task.startedAt} running />{task.events ? ` · ${task.events} 次事件` : ""}</span>{view.live && <button className="link" onClick={() => api.stopTask(task.id, sessionId).catch(onError)}>停止</button>}</div>
      <OutputTail sessionId={sessionId} taskId={task.id} running={view.live} />
    </section>)}
    {ended.length > 0 && <section className="finished-tasks">
      <button className="finished-toggle" aria-expanded={showEnded} onClick={() => setShowEnded(!showEnded)}>{ended.length} 个已结束</button>
      {showEnded && ended.map(entry => {
        if (entry.kind === "agent") {
          const a = entry.agent;
          return <button className="finished-row" key={`agent:${a.id}`} onClick={() => select(a.id)}><strong>{a.description}</strong><span>{a.status}</span><AgentTime agent={a} /></button>;
        }
        const t = entry.task;
        const key = t.key ?? t.id;
        const open = expandedTask === key;
        return <div key={`task:${key}`}>
          <button className="finished-row" aria-expanded={open} data-testid="finished-task" onClick={() => setExpandedTask(open ? null : key)}>
            <strong>{visibleControls(t.description || t.command.split("\n")[0] || (t.kind === "monitor" ? "监视器" : "后台命令"))}</strong><span>{taskStatus(t)}</span><Elapsed start={t.startedAt} end={t.endedAt} />
          </button>
          {open && <><pre className="background-command">{t.command}</pre>
            {t.previous || !view.live ? <RecordedOutput task={t} />
              : t.status === "stopped" && t.endedAt === undefined
              ? <div className="output-tail">正在收尾…</div>
              : <OutputTail sessionId={sessionId} taskId={t.id} running={false} finishedOutput={finishedOutput} />}</>}
        </div>;
      })}
    </section>}
  </div>;
}

function OutputTail({ sessionId, taskId, running, finishedOutput }: { sessionId: string; taskId: string; running: boolean; finishedOutput?: FinishedOutput }) {
  const [text, setText] = useState("正在读取输出…");
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try { const out = await (finishedOutput ? finishedOutput(taskId) : api.taskOutput(sessionId, taskId)); if (active) setText(out || "（暂无输出）"); }
      catch { if (active) setText("输出已不可用"); }
      if (active && running) timer = setTimeout(refresh, 1500);
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [sessionId, taskId, running, finishedOutput]);
  return <pre className="output-tail">{text}</pre>;
}
