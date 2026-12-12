import { windows } from "./host-ui";
import { Icon } from "./Icon";
import { useEffect, useState } from "react";
import type { AwayAction, Mode, Schedule, ScheduledTask, SchedulerPrefs, TaskDraft } from "../../shared/types";
import { formatLocalTime } from "../../shared/time";

const api = window.heyclaude;
const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
const pad = (n: number) => String(n).padStart(2, "0");
const when = (t?: number) => (t ? formatLocalTime(t) : "—");

type Freq = "daily" | "weekdays" | "weekly" | "hourly" | "every" | "once" | "custom";
interface Form { id?: string; title: string; prompt: string; workspace: string; mode: Mode; awayAction: AwayAction; enabled: boolean; freq: Freq; time: string; dow: string; minutes: string; onceAt: string; cron: string }

const WEEK = ["日", "一", "二", "三", "四", "五", "六"];
const STATUS: Record<string, string> = { running: "运行中", success: "完成", error: "失败", needs_input: "等你确认", skipped: "已跳过" };

function toSchedule(f: Form): Schedule {
  const [h, m] = f.time.split(":").map(Number);
  switch (f.freq) {
    case "daily": return { type: "cron", expr: `${m} ${h} * * *` };
    case "weekdays": return { type: "cron", expr: `${m} ${h} * * 1-5` };
    case "weekly": return { type: "cron", expr: `${m} ${h} * * ${f.dow}` };
    case "hourly": return { type: "cron", expr: `${m} * * * *` };
    case "every": return { type: "cron", expr: `*/${Math.max(1, Math.min(59, Number(f.minutes) || 30))} * * * *` };
    case "once": return { type: "once", at: new Date(f.onceAt).getTime() };
    case "custom": return { type: "cron", expr: f.cron.trim() };
  }
}

function fromTask(t?: ScheduledTask, lastWorkspace?: string): Form {
  const now = new Date(Date.now() + 3600_000);
  const base: Form = {
    title: "", prompt: "", workspace: lastWorkspace ?? "", mode: "auto", awayAction: "wait", enabled: true, freq: "daily", time: "09:00", dow: "1", minutes: "30",
    onceAt: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:00`, cron: "0 9 * * *",
  };
  if (!t) return base;
  const f: Form = { ...base, id: t.id, title: t.title, prompt: t.prompt, workspace: t.workspace, mode: t.mode, awayAction: t.awayAction === "deny" ? "deny" : "wait", enabled: t.enabled };
  if (t.schedule.type === "once") {
    const d = new Date(t.schedule.at);
    return { ...f, freq: "once", onceAt: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}` };
  }
  const e = t.schedule.expr, p = e.split(/\s+/);
  const time = /^\d+$/.test(p[0]) && /^\d+$/.test(p[1]) ? `${pad(+p[1])}:${pad(+p[0])}` : "09:00";
  if (/^\d+ \d+ \* \* \*$/.test(e)) return { ...f, freq: "daily", time };
  if (/^\d+ \d+ \* \* 1-5$/.test(e)) return { ...f, freq: "weekdays", time };
  if (/^\d+ \d+ \* \* [0-6]$/.test(e)) return { ...f, freq: "weekly", time, dow: p[4] };
  if (/^\d+ \* \* \* \*$/.test(e)) return { ...f, freq: "hourly", time: `00:${pad(+p[0])}` };
  const every = e.match(/^\*\/(\d+) \* \* \* \*$/);
  if (every) return { ...f, freq: "every", minutes: every[1] };
  return { ...f, freq: "custom", cron: e };
}

export function TasksDialog({ onClose, onOpenSession, lastWorkspace }: { onClose: () => void; onOpenSession: (id: string) => void; lastWorkspace?: string }) {
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [prefs, setPrefs] = useState<SchedulerPrefs>({ keepAwake: false });
  const [form, setForm] = useState<Form | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    void api.listTasks().then((r) => { setTasks(r.tasks); setPrefs(r.prefs); });
    return api.onEvent((e) => { if (e.type === "tasks") { setTasks(e.tasks); setPrefs(e.prefs); } });
  }, []);

  const act = (p: Promise<unknown>) => p.then(() => setErr(null)).catch((e) => setErr(clean(e)));

  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog tasks-dialog" onKeyDown={(e) => { if (e.key === "Escape") form ? setForm(null) : onClose(); }}>
        {form ? (
          <TaskForm form={form} setForm={setForm} onCancel={() => { setForm(null); setErr(null); }}
            onSave={async (draft) => { await api.saveTask(draft); setForm(null); setErr(null); }} />
        ) : (
          <>
            <div className="tasks-head">
              <h2>定时任务</h2>
              <button className="primary" onClick={() => setForm(fromTask(undefined, lastWorkspace))}>＋ 新建任务</button>
            </div>
            <p className="hint">
              任务在这台电脑上运行，到点后在后台新开一个会话。应用关着或电脑休眠时错过的，会在下次打开或唤醒时补跑一次。
              {windows ? "关闭最后一个窗口会退出应用。" : "关窗口不会退出应用（⌘Q 才会）。"}无人值守时，要你确认的步骤会发通知，10 分钟内没人批准就跳过这一步。
            </p>
            <label className="check"><input type="checkbox" checked={prefs.keepAwake} onChange={(e) => act(api.setSchedulerPrefs({ keepAwake: e.target.checked }))} />
              有启用的任务时，阻止电脑自动休眠（合上盖子仍会休眠）</label>
            {err && <div className="form-error">{err}</div>}
            <div className="task-list">
              {tasks.length === 0 && <div className="empty">还没有定时任务。</div>}
              {tasks.map((t) => (
                <div key={t.id} className={`task-row ${t.enabled ? "" : "off"}`}>
                  <label className="switch" title={t.enabled ? "已启用" : "已停用"}>
                    <input type="checkbox" checked={t.enabled}
                      onChange={(e) => act(api.saveTask({ ...t, enabled: e.target.checked }))} />
                    <span />
                  </label>
                  <div className="task-main">
                    <div className="task-title">{t.title}{t.promptBy === "agent" && <span className="badge muted" title="此任务的提示词由 Claude 编写"> 由 Claude 创建</span>}</div>
                    <div className="task-sub">
                      <ScheduleText schedule={t.schedule} /> · 下次 {t.enabled ? when(t.retry && !(t.nextRunAt! < t.retry.at) ? t.retry.at : t.nextRunAt) : "—"} · {t.workspace.split(/[\\/]/).filter(Boolean).pop()}
                    </div>
                    {t.workspaceError && <div className="task-last error" role="alert">工作区不可用：{t.workspaceError}</div>}
                    {t.lastRunAt && (
                      <div className={`task-last ${t.lastStatus ?? ""}`}>
                        {t.lastStatus === "queued" ? <span className="queue-clock" role="img" aria-label="排队中" title="排队中"><Icon name="clock" size={13} /></span>
                          : <>上次 {when(t.lastRunAt)}：{STATUS[t.lastStatus ?? ""] ?? t.lastStatus}{t.lastNote ? ` · ${t.lastNote}` : ""}</>}
                        {t.lastSessionId && <button className="link" onClick={() => onOpenSession(t.lastSessionId!)}>查看</button>}
                      </div>
                    )}
                  </div>
                  <div className="task-actions">
                    <button className="icon-button" title="立即运行" aria-label="立即运行" onClick={() => act(api.runTaskNow(t.id))} disabled={t.lastStatus === "queued" || t.lastStatus === "running" || t.lastStatus === "needs_input"}><Icon name="play" size={15} /></button>
                    <button className="icon-button" title="编辑任务" aria-label="编辑" onClick={() => setForm(fromTask(t))}><Icon name="edit" size={15} /></button>
                    <button className="icon-button delete-task" title="删除任务" aria-label="删除" onClick={() => { if (confirm(`删除任务「${t.title}」？`)) void act(api.deleteTask(t.id)); }}><Icon name="trash" size={15} /></button>
                  </div>
                </div>
              ))}
            </div>
            <div className="dialog-actions"><button className="secondary" onClick={onClose}>关闭</button></div>
          </>
        )}
      </div>
    </div>
  );
}

function ScheduleText({ schedule }: { schedule: Schedule }) {
  const [text, setText] = useState("");
  useEffect(() => { void api.describeSchedule(schedule).then((r) => setText(r.text || r.error || "")); }, [JSON.stringify(schedule)]);
  return <span>{text}</span>;
}

function TaskForm({ form, setForm, onSave, onCancel }: { form: Form; setForm: (f: Form) => void; onSave: (d: TaskDraft) => Promise<void>; onCancel: () => void }) {
  const [preview, setPreview] = useState<{ text: string; next?: number; error?: string }>({ text: "" });
  const [err, setErr] = useState<string | null>(null);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm({ ...form, [k]: v });

  useEffect(() => { void api.describeSchedule(toSchedule(form)).then(setPreview); }, [form.freq, form.time, form.dow, form.minutes, form.onceAt, form.cron]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    try {
      await onSave({ id: form.id, title: form.title, prompt: form.prompt, workspace: form.workspace, mode: form.mode, awayAction: form.awayAction, enabled: form.enabled, schedule: toSchedule(form) });
    } catch (x) { setErr(clean(x)); }
  }

  return (
    <form onSubmit={submit} className="task-form">
      <h2>{form.id ? "编辑定时任务" : "新建定时任务"}</h2>
      <label>标题<input value={form.title} onChange={(e) => set("title", e.target.value)} placeholder="比如：每日依赖检查" autoFocus /></label>
      <label>让 Claude 做什么<textarea rows={4} value={form.prompt} onChange={(e) => set("prompt", e.target.value)}
        placeholder="写清楚要做的事和结果放哪里，比如：运行 npm outdated，把可以安全升级的依赖列在 reports/deps.md 里。" /></label>
      <label>工作目录
        <div className="pick-row">
          <code className="path">{form.workspace || "（未选择）"}</code>
          <button type="button" className="secondary" onClick={async () => { const d = await api.pickWorkspace(); if (d) set("workspace", d); }}>选择…</button>
        </div>
      </label>
      <div className="row">
        <label>频率
          <select value={form.freq} onChange={(e) => set("freq", e.target.value as Freq)}>
            <option value="daily">每天</option><option value="weekdays">工作日</option><option value="weekly">每周</option>
            <option value="hourly">每小时</option><option value="every">每隔几分钟</option><option value="once">只运行一次</option><option value="custom">自定义（cron）</option>
          </select>
        </label>
        {form.freq === "weekly" && (
          <label>星期<select value={form.dow} onChange={(e) => set("dow", e.target.value)}>{WEEK.map((w, i) => <option key={i} value={String(i)}>周{w}</option>)}</select></label>
        )}
        {["daily", "weekdays", "weekly"].includes(form.freq) && <label>时间<input type="time" value={form.time} onChange={(e) => set("time", e.target.value)} /></label>}
        {form.freq === "hourly" && <label>第几分<input type="number" min={0} max={59} value={Number(form.time.split(":")[1])} onChange={(e) => set("time", `00:${pad(Math.max(0, Math.min(59, +e.target.value || 0)))}`)} /></label>}
        {form.freq === "every" && <label>间隔（分钟）<input type="number" min={1} max={59} value={form.minutes} onChange={(e) => set("minutes", e.target.value)} /></label>}
        {form.freq === "once" && <label>时间<input type="datetime-local" value={form.onceAt} onChange={(e) => set("onceAt", e.target.value)} /></label>}
        {form.freq === "custom" && <label>cron（分 时 日 月 周）<input value={form.cron} onChange={(e) => set("cron", e.target.value)} placeholder="0 9 * * 1-5" /></label>}
      </div>
      <div className={`preview ${preview.error ? "bad" : ""}`}>{preview.error ? preview.error : `${preview.text}${preview.next ? ` · 下次：${when(preview.next)}` : ""}`}</div>
      <label>无人值守时的审批
        <select value={form.mode} data-testid="task-mode" onChange={(e) => {
          const next = e.target.value as Mode;
          if (next === "bypass" && form.mode !== "bypass" && !window.confirm("让这个定时任务用 Bypass 模式？\n\n它无人值守运行时，所有操作都直接执行、不等任何确认，包括删除文件、危险命令、读取凭据和访问内网。")) return;
          set("mode", next);
        }}>
          <option value="auto">Auto（推荐）：自动判断，需要确认时等你批准</option>
          <option value="acceptEdits">自动编辑：改文件自动进行，命令都等你确认</option>
          <option value="ask">每次询问：每一步都等你确认</option>
          <option value="bypass">Bypass：什么都不问，危险命令也直接执行</option>
        </select>
      </label>
      {/* Issue #20: still a denial, never an approval; only how long the run waits for you. */}
      <label className="check"><input type="checkbox" data-testid="task-deny-away" checked={form.awayAction === "deny"} onChange={(e) => set("awayAction", e.target.checked ? "deny" : "wait")} /> 需要确认时不等我，直接拒绝那一步</label>
      <p className="hint">默认会等你一段时间再拒绝，期间电脑保持唤醒。勾选后这类步骤立即被拒绝、任务接着往下做；不会自动批准任何操作。</p>
      <label className="check"><input type="checkbox" checked={form.enabled} onChange={(e) => set("enabled", e.target.checked)} /> 启用</label>
      {err && <div className="form-error">{err}</div>}
      <div className="dialog-actions">
        <button type="button" className="secondary" onClick={onCancel}>取消</button>
        <button type="submit" className="primary">保存</button>
      </div>
    </form>
  );
}
