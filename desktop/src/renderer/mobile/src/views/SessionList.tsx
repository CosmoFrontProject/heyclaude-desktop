import { useRef, useState } from "react";
import { Icon } from "../../../src/Icon";
import type { AppState } from "../state/store";
import { groupSessions } from "../state/selectors";

function relative(at: number) {
  const min = Math.max(0, Math.floor((Date.now() - at) / 60000));
  if (min < 1) return "刚刚";
  if (min < 60) return min + " 分钟前";
  if (min < 1440) return Math.floor(min / 60) + " 小时前";
  return Math.floor(min / 1440) + " 天前";
}
export function SessionList({ state, open, create, refresh, onError }: {
  state: AppState; open(key: string): void; create(): void; refresh(): Promise<void>; onError(e: unknown): void;
}) {
  const { groups, needsInput } = groupSessions(state.servers, state.sessions);
  const start = useRef<number | null>(null);
  const [pull, setPull] = useState(0), [loading, setLoading] = useState(false);
  const connected = state.conn.kind === "connected";
  return <main className="phone-list scroll-page" onTouchStart={e => { start.current = e.currentTarget.scrollTop <= 0 ? e.touches[0].clientY : null; }}
    onTouchMove={e => { if (start.current !== null) setPull(Math.max(0, e.touches[0].clientY - start.current)); }}
    onTouchCancel={() => { start.current = null; setPull(0); }}
    onTouchEnd={() => {
      if (pull > 72 && !loading && connected) { setLoading(true); void refresh().catch(onError).finally(() => setLoading(false)); }
      start.current = null; setPull(0);
    }}>
    <div className="list-brand"><img src="/mobile/icons/180.png" width="26" height="26" alt=""/>heyClaude</div>
    <header className="list-head"><h1>会话</h1><button className="secondary" disabled={!connected} onClick={create}><Icon name="plus" size={16}/> 新建</button></header>
    <div className="list-sub">{state.desktop?.name}{needsInput > 0 && <span> · {needsInput} 个需要处理</span>}</div>
    {(pull > 25 || loading) && <p role="status">{loading ? "正在刷新…" : pull > 72 ? "松开刷新" : "下拉刷新"}</p>}
    {groups.map(({ server, sessions }) => <section className="server-group" key={server.id}><h2>{server.name}<span>{sessions.length}</span></h2>
      {sessions.map(s => <button key={s.key} className={'session-row ' + (s.needsInput ? "needs-input" : "")} disabled={!connected} onClick={() => open(s.key)}>
        <div className="row-title">{s.unread && <i aria-label="未读"/>}{s.title || "未命名会话"}</div>
        <time>{relative(s.updatedAt)}</time><div className="row-info"><Icon name="folder" size={14}/>{s.workspace.split(/[\\/]/).filter(Boolean).at(-1)}
          {s.running && <span>运行中</span>}</div>{s.needsInput && <b>需要处理</b>}
      </button>)}{!sessions.length && <p>暂无会话</p>}</section>)}
  </main>;
}
