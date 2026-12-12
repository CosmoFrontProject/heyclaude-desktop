import { useEffect, useRef, useState } from "react";
import type { SessionView } from "../../../shared/types";
import { usePlugins } from "./usePlugins";
import { FlameIcon } from "./PluginIcon";
import "./plugins.css";

const HOUR = 60 * 60_000;
// At most 24 hours (owner, 2026-12-01); must match KEEP_WARM_LIMITS in main/plugins/official/keep-warm.ts.
const LIMITS: { ms: number; label: string }[] = [
  { ms: HOUR, label: "1 小时" }, { ms: 2 * HOUR, label: "2 小时" }, { ms: 4 * HOUR, label: "4 小时" }, { ms: 8 * HOUR, label: "8 小时" }, { ms: 24 * HOUR, label: "24 小时" },
];
const clock = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
};
const time = (at: number) => new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });

/**
 * Official keep warm (保热) for one conversation, in the composer's options row. Shown only while the official plugin
 * is on (plugins page). Click: a panel to choose how long to keep it warm after the last message, or to stop.
 */
export default function KeepWarmButton({ view, onError }: { view: SessionView; onError: (e: unknown) => void }) {
  const { list } = usePlugins();
  const warm = view.aux?.keepWarm;
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!warm?.on && !open) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [warm?.on, open]);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc, true);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc, true); };
  }, [open]);
  if (!list?.official?.keepWarm || !view.live || !view.meta || !warm) return null;

  const interval = warm.ttlMs - 60_000;
  const state = !warm.on ? "off" : warm.refreshing ? "refreshing" : warm.waiting ? "waiting" : "on";
  const label = state === "off" ? "保热" : state === "refreshing" ? "续热中…" : state === "waiting" ? "保热 · 等下一轮"
    : warm.nextAt ? `保热 ${clock(warm.nextAt - now)}` : "保热中";
  const choose = (ms: number) => {
    setBusy(true);
    void window.heyPlugins!.keepWarm(view.meta!.id, true, ms).then(() => setOpen(false)).catch(onError).finally(() => setBusy(false));
  };
  const stop = () => {
    setBusy(true);
    void window.heyPlugins!.keepWarm(view.meta!.id, false).then(() => setOpen(false)).catch(onError).finally(() => setBusy(false));
  };
  const current = warm.on ? (warm.limitMs === undefined ? 2 * HOUR : warm.limitMs) : undefined;

  return <div className="keep-warm" ref={root}>
    <button type="button" className={`keep-warm-button ${state}${warm.note ? " noted" : ""}`} data-testid="keep-warm" aria-pressed={warm.on}
      aria-expanded={open} aria-haspopup="dialog" disabled={busy || (!warm.on && !warm.available)} title={warm.available ? undefined : "这个服务器不支持保热"}
      onClick={() => setOpen(!open)}>
      <span className="keep-warm-flame"><FlameIcon size={13} /></span>
      <span className="keep-warm-label">{label}</span>
    </button>
    {open && <div className="keep-warm-panel" role="dialog" aria-label="保热">
      <div className="keep-warm-panel-head">
        <span className="keep-warm-panel-mark"><FlameIcon size={18} /></span>
        <div><strong>{warm.on ? "这个对话正在保热" : "给这个对话保热"}</strong>
          <small>空闲时每 {Math.round(interval / 60_000)} 分钟左右续一次缓存，续热不会出现在对话里</small></div>
      </div>
      {warm.on && <dl className="keep-warm-facts">
        <dt>下次续热</dt><dd>{state === "waiting" ? "缓存已过期，下一轮对话后开始" : state === "refreshing" ? "正在续" : warm.nextAt ? `${clock(warm.nextAt - now)} 后` : "—"}</dd>
        <dt>已续热</dt><dd>{warm.count} 次</dd>
        <dt>保持到</dt><dd>{warm.stopsAt ? `${time(warm.stopsAt)}（从最后一条消息算起）` : "—"}</dd>
      </dl>}
      <div className="keep-warm-question">{warm.on ? "改成离开后保持：" : "离开后保持多久？"}</div>
      <div className="keep-warm-choices">{LIMITS.map(choice => <button key={choice.label} type="button" disabled={busy}
        className={`keep-warm-choice${current === choice.ms ? " selected" : ""}`} aria-pressed={current === choice.ms} onClick={() => choose(choice.ms)}>
        <span>{choice.label}</span>
      </button>)}</div>
      <p className="keep-warm-compare">从你最后一条消息算起；发新消息会重新计时。关掉对话或退出应用也会停止。</p>
      {warm.note && <p className="keep-warm-note">{warm.note}</p>}
      {warm.on && <button type="button" className="keep-warm-stop" disabled={busy} onClick={stop}>停止保热</button>}
    </div>}
  </div>;
}
