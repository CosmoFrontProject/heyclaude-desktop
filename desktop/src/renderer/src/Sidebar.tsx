import { shortcutKey, shortcutLabel } from "./host-ui";
import { FeedbackDialog } from "./FeedbackDialog";
import { useEffect, useMemo, useState, type ReactNode, type RefObject } from "react";
import type { Connection, RemoteState, SessionMeta, SidebarPrefs, SpaceActivity } from "../../shared/types";
import { activeSessionIds, sidebarGroups, sessionTree, formatLocalTime, type SidebarGroup } from "./presentation";
import { AUTH_MESSAGE } from "../../shared/connections";
import { DEFAULT_SIDEBAR } from "../../shared/ui-prefs";

import { Icon, QueueClock } from "./Icon";

const api = window.heyclaude;
export const folderName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
/** Issue #84: a new conversation still starting, or one that did not start (not a saved session). */
const isStart = (s: SessionMeta) => !!s.starting || s.startError !== undefined;

export function Sidebar({ sessions, connections = [], states = [], selectedConnectionId, activity = [], onSelect, selected, ready, searchRef, onStart, onSettings, onTasks, onError, prefs = DEFAULT_SIDEBAR, onPrefs, onNotice, footer, update }: {
  states?: RemoteState[]; selectedConnectionId?: string; activity?: SpaceActivity[]; onSelect?: (id: string) => void;
  sessions: SessionMeta[]; connections?: Connection[]; selected?: string; ready: boolean; searchRef: RefObject<HTMLInputElement | null>;
  onStart: () => void; onSettings: () => void; onTasks: () => void; onError: (e: unknown) => void;
  /** Issue #20: grouping and pins, kept in the settings file. */
  prefs?: SidebarPrefs; onPrefs?: (prefs: SidebarPrefs) => void; onNotice?: (message: string) => void; footer?: ReactNode; update?: ReactNode;
}) {
  const [feedback, setFeedback] = useState(false);
  const [archive, setArchive] = useState<Awaited<ReturnType<typeof api.archivedSessions>> | null>(null);
  const other = activity.filter(s => s.id !== selectedConnectionId).sort((a, b) => b.waiting - a.waiting);
  const waiting = other.reduce((sum, s) => sum + s.waiting, 0);
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [groupMenu, setGroupMenu] = useState(false);
  const current = connections.find(c => c.id === selectedConnectionId) ?? connections[0];
  function serverLabel(c: Connection) {
    const auth = states.find(s => s.connectionId === c.id)?.authStatus;
    return c.name + " · " + (auth ? AUTH_MESSAGE[auth] : c.authMode === "claude-login" ? "Claude 登录" : "API key");
  }
  function openSearch() { setSearchOpen(true); requestAnimationFrame(() => searchRef.current?.focus()); }
  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => { if (shortcutKey(e) && !e.altKey && e.key.toLowerCase() === "k") { e.preventDefault(); openSearch(); } };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, []);
  const [menu, setMenu] = useState<string | null>(null);
  const [action, setAction] = useState<{ kind: "rename" | "delete"; session: SessionMeta } | null>(null);
  const [title, setTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(timer); }, []);
  // Issue #92: active conversations come first in their group. While the pointer is over the list the order of what
  // is active stays as it was, so the row about to be clicked does not jump away when a conversation finishes.
  const [frozen, setFrozen] = useState<ReadonlySet<string> | null>(null);
  const groups = useMemo(() => sidebarGroups(sessions, prefs, search, now, frozen ?? undefined), [sessions, prefs, search, now, frozen]);
  // “已归档”组默认收起，只在这个窗口里记开关；搜索时总是展开。
  const [archiveOpen, setArchiveOpen] = useState(false);
  // 多选模式：点会话是勾选，不是打开。
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const groupOpen = (group: SidebarGroup) => !!search || (group.archived ? archiveOpen : !prefs.collapsedGroups?.includes(group.key));
  const visibleIds = groups.filter(groupOpen).flatMap(g => g.sessions.filter(s => !isStart(s)).map(s => s.id));
  function stopSelecting() { setSelecting(false); setPicked(new Set()); }
  function pick(id: string) { setPicked(prev => { const next = new Set(prev); if (!next.delete(id)) next.add(id); return next; }); }
  useEffect(() => {
    if (!selecting) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape" && !document.querySelector(".overlay")) stopSelecting(); };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [selecting]);
  /** 归档或取消归档；主进程跳过正在用的会话。 */
  async function setArchived(list: SessionMeta[], archived: boolean): Promise<boolean> {
    setMenu(null);
    if (!list.length) return false;
    try {
      const { changed, skipped } = await api.archiveSessions(list.map(s => s.id), archived);
      const busy = skipped ? `；${skipped} 个正在使用，没有归档` : "";
      if (!archived) onNotice?.(`已恢复 ${changed} 个会话`);
      else if (list.length === 1 && changed === 1) onNotice?.(`已归档「${list[0].title}」，在侧栏最下面的“已归档”里可以找到`);
      else onNotice?.(`已归档 ${changed} 个会话${busy}`);
      return true;
    } catch (e) { onError(e); return false; }
  }
  async function archivePicked(archived: boolean) {
    if (await setArchived(sessions.filter(s => picked.has(s.id)), archived)) stopSelecting();
  }
  const toggle = (list: string[], value: string) => list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
  const pinSession = (id: string) => { setMenu(null); onPrefs?.({ ...prefs, pinnedSessions: toggle(prefs.pinnedSessions, id) }); };
  const pinProject = (project: string) => onPrefs?.({ ...prefs, pinnedProjects: toggle(prefs.pinnedProjects, project) });
  async function exportSession(session: SessionMeta) {
    setMenu(null);
    try { const file = await api.exportSession(session.id); if (file) onNotice?.(`已导出到 ${file}`); }
    catch (e) { onError(e); }
  }
  // Both sidebar menus close on a press anywhere else (which still does its own thing) and when the window loses focus.
  useEffect(() => {
    if (!menu && !groupMenu) return;
    const close = (e: MouseEvent) => {
      const target = e.target as Element;
      const inTools = !!target.closest(".sidebar-tools");
      if (menu && !target.closest(".session-menu-toggle") && !(target.closest(".session-menu") && !inTools)) setMenu(null);
      if (groupMenu && !(inTools && target.closest(".session-menu, [aria-label='分组方式']"))) setGroupMenu(false);
    };
    const blur = () => { setMenu(null); setGroupMenu(false); };
    document.addEventListener("mousedown", close);
    window.addEventListener("blur", blur);
    return () => { document.removeEventListener("mousedown", close); window.removeEventListener("blur", blur); };
  }, [menu, groupMenu]);
  function choose(kind: "rename" | "delete", session: SessionMeta) { setMenu(null); setAction({ kind, session }); setTitle(session.title); }
  async function save() {
    if (!action || saving) return;
    setSaving(true);
    try {
      if (action.kind === "rename") await api.renameSession(action.session.id, title.trim());
      else await api.deleteSession(action.session.id);
      setAction(null);
    } catch (e) { onError(e); }
    finally { setSaving(false); }
  }
  return <aside className="sidebar">
    <div className="drag" />
    <div className="sidebar-tools">
      <button className="icon-button" title={`搜索会话（${shortcutLabel}K）`} aria-label="搜索会话" aria-expanded={searchOpen}
        onClick={() => { if (searchOpen) { setSearchOpen(false); setSearch(""); } else openSearch(); }}><Icon name="search" /></button>
      {onPrefs && <div className="group-picker" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setGroupMenu(false); }}>
        <button className="icon-button" aria-label="分组方式" title="分组方式" aria-expanded={groupMenu} onClick={() => setGroupMenu(!groupMenu)}><Icon name="filter" /></button>
        {groupMenu && <div role="menu" className="session-menu">{(["project", "date"] as const).map(by =>
          <button key={by} role="menuitemradio" aria-checked={prefs.groupBy === by} data-testid={`group-by-${by}`} onClick={() => { onPrefs({ ...prefs, groupBy: by }); setGroupMenu(false); }}>{by === "project" ? "按项目" : "按时间"}{by === prefs.groupBy && " ✓"}</button>)}</div>}
      </div>}
      <button className="icon-button" data-testid="select-sessions" aria-label="选择多个会话" title="选择多个会话（批量归档）" aria-pressed={selecting}
        onClick={() => { if (selecting) stopSelecting(); else { setMenu(null); setSelecting(true); } }}><Icon name="check" /></button>
      <button className="icon-button" data-testid="new-session" aria-label="新会话" title={`新会话（${shortcutLabel}N）`} onClick={onStart} disabled={!ready}><Icon name="plus" /></button>
    </div>
    {searchOpen && <div className="sidebar-search-wrap"><input ref={searchRef} className="sidebar-search" data-testid="sidebar-search" aria-label="搜索会话" placeholder="搜索会话或文件夹" value={search} onChange={e => setSearch(e.target.value)} /></div>}
    <div className="session-list" onMouseEnter={() => setFrozen(activeSessionIds(sessions))} onMouseLeave={() => setFrozen(null)}>
      {!groups.length && <div className="empty">{search ? "没有匹配的会话" : "会话会保存在这里"}</div>}
      {groups.map((group) => <section className={`session-date-group session-group${group.project ? " project-group" : ""}`} key={group.key} data-testid="session-group">
        <div className="list-label" title={group.title}><button className="group-heading" aria-expanded={groupOpen(group)} data-testid={group.archived ? "archived-group" : undefined}
            onClick={() => group.archived ? setArchiveOpen(!archiveOpen) : onPrefs?.({ ...prefs, collapsedGroups: toggle(prefs.collapsedGroups ?? [], group.key) })}>{group.label}<Icon name="down" size={13} /></button>
          {!group.pinned && !group.archived && !selecting && <button className="project-pin group-archive" data-testid="archive-group" aria-label={`归档本组：${group.label}`} title="归档这一组里的会话（正在使用的会跳过）"
            onClick={() => void setArchived(group.sessions.filter(s => !isStart(s)), true)}>归档</button>}
          {group.project && onPrefs && <button className="project-pin" aria-pressed={!!group.pinned} aria-label={`${group.pinned ? "取消置顶" : "置顶"}项目：${group.label}`} onClick={() => pinProject(group.project!)}>{group.pinned ? "取消置顶" : "置顶"}</button>}
        </div>
        {groupOpen(group) && sessionTree(group.sessions).map(({ session: s, depth }) => <div key={s.id} style={{ paddingLeft: Math.min(depth, 5) * 14 }} className={`session-entry ${selected === s.id ? "active" : ""}${group.archived ? " archived" : ""}`} onContextMenu={(e) => { e.preventDefault(); if (!selecting && !s.starting) setMenu(s.id); }} onKeyDown={(e) => { if (e.key === "Escape" && menu === s.id) { e.stopPropagation(); setMenu(null); } }}>
          <button className={`session-row ${selected === s.id ? "active" : ""}`} data-testid={selecting ? "pick-session" : undefined} aria-pressed={selecting ? picked.has(s.id) : undefined}
            onClick={() => selecting ? isStart(s) || pick(s.id) : api.openSession(s.id).catch(onError)}
            title={s.startError !== undefined ? `没能开始：${s.startError}\n点开把消息放回输入框重试` : `${s.workspace}\n${formatLocalTime(s.updatedAt)}${s.archivedAt !== undefined ? `\n归档于 ${formatLocalTime(s.archivedAt)}` : ""}`}>
            {selecting && <span className={`pick-box${picked.has(s.id) ? " on" : ""}`} aria-hidden="true">{picked.has(s.id) && <Icon name="check" size={11} />}</span>}
            <span className="title">{s.taskId && <span title="定时任务" aria-label="定时任务"><Icon name="clock" size={13} /> </span>}{s.taskId ? s.title.replace(/^⏱\s*/, "") : s.title}</span>
            {/* Like Claude: orange waits for you, gray is working, blue finished while you were elsewhere; nothing otherwise. */}
            {s.starting ? <span className="session-dot running" data-testid="session-dot" aria-label="正在启动" title="正在连接服务器，连上后在后台开始" />
              : s.startError !== undefined ? <span className="session-dot start-failed" data-testid="session-dot" aria-label="没能开始" title="没能开始，点开重试" />
              : !s.needsInput && s.queueAhead !== undefined ? <QueueClock ahead={s.queueAhead} sidebar /> : (s.needsInput || s.running || s.unread) && <span className={`session-dot ${s.needsInput ? "needs-input" : s.running ? "running" : "unread"}`}
              data-testid="session-dot" aria-label={s.needsInput ? "等你回复" : s.running ? "运行中" : "已完成，未查看"} title={s.needsInput ? "等你回复" : s.running ? "运行中" : "已完成，未查看"} />}
            {s.forkedFrom && <span className="branch-mark" aria-label="分叉会话"><Icon name="branch" size={13} /></span>}
          </button>
          {!selecting && !s.starting && <button className="session-menu-toggle" title="管理会话" aria-label={`管理会话：${s.title}`} aria-expanded={menu === s.id} onClick={() => setMenu(menu === s.id ? null : s.id)}><Icon name="more" size={16} /></button>}
          {menu === s.id && !selecting && (s.startError !== undefined ? <div className="session-menu" role="menu" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setMenu(null); } }}>
            <button role="menuitem" className="delete-session" onClick={() => { setMenu(null); void api.discardStart(s.id).catch(onError); }}>丢弃这条消息</button>
          </div> : !isStart(s) && <div className="session-menu" role="menu" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setMenu(null); } }}>
            <button role="menuitem" onClick={() => choose("rename", s)}>重命名</button>
            {onPrefs && <button role="menuitem" data-testid="pin-session" onClick={() => pinSession(s.id)}>{prefs.pinnedSessions.includes(s.id) ? "取消置顶" : "置顶"}</button>}
            <button role="menuitem" data-testid="export-session" onClick={() => void exportSession(s)}>导出 Markdown…</button>
            {s.archivedAt !== undefined ? <button role="menuitem" data-testid="unarchive-session" onClick={() => void setArchived([s], false)}>取消归档</button>
              : !s.running && !s.needsInput && !s.background && <button role="menuitem" data-testid="archive-session" onClick={() => void setArchived([s], true)}>归档</button>}
            {s.online && !s.running && !s.needsInput && !s.background && <button role="menuitem" onClick={() => {
              setMenu(null); void api.disconnectSession(s.id, s.connectionId!).catch(onError);
            }}>断开</button>}
            <button role="menuitem" className="delete-session" onClick={() => choose("delete", s)}>删除</button>
          </div>)}
        </div>)}
      </section>)}
    </div>
    {archive && <div className="overlay"><section className="dialog" role="dialog" aria-label="未归属的历史">
      <h2>未归属的历史</h2>
      {archive.length === 0 && <p className="hint">暂无未归属的会话。</p>}
      {archive.map(({ owner, meta }) => <button className="session-row" key={owner + "/" + meta.id} onClick={() => {
        api.openArchive(owner, meta.id).then(() => setArchive(null)).catch(onError);
      }}>{meta.title}<span className="sub">{meta.connectionName ?? owner} · {folderName(meta.workspace)}</span></button>)}
      <div className="dialog-actions"><button onClick={() => setArchive(null)}>关闭</button></div>
    </section></div>}
    {feedback && <FeedbackDialog onClose={() => setFeedback(false)} />}
    {selecting && <div className="sidebar-select-bar" role="toolbar" aria-label="批量管理会话">
      <span className="count">已选 {picked.size}</span>
      <button className="link" onClick={() => setPicked(visibleIds.every(id => picked.has(id)) ? new Set() : new Set(visibleIds))}>{visibleIds.length && visibleIds.every(id => picked.has(id)) ? "全不选" : "全选"}</button>
      <span className="spacer" />
      {sessions.some(s => picked.has(s.id) && s.archivedAt !== undefined) && <button data-testid="unarchive-picked" onClick={() => void archivePicked(false)}>取消归档</button>}
      <button className="primary" data-testid="archive-picked" disabled={!sessions.some(s => picked.has(s.id) && s.archivedAt === undefined)} onClick={() => void archivePicked(true)}>归档</button>
      <button className="secondary" onClick={stopSelecting}>完成</button>
    </div>}
    {footer}
    <div className="sidebar-account">
      <select aria-label="侧栏服务器" value={current?.id ?? ""} title={current ? serverLabel(current) : "服务器与历史"} onChange={e => {
        const value = e.target.value;
        if (value === ":history") void api.archivedSessions().then(setArchive).catch(onError);
        else if (value === ":feedback") setFeedback(true);
        else if (value === ":tasks") onTasks();
        else onSelect?.(value);
      }}>
        {!current && <option value="">尚无服务器</option>}
        {connections.map(c => {
          const pending = activity.find(a => a.id === c.id)?.waiting ?? 0;
          return <option key={c.id} value={c.id}>{serverLabel(c)}{pending ? ` · ${pending} 待确认` : ""}</option>;
        })}
        <optgroup label="管理">
          <option value=":tasks" disabled={!current}>定时任务</option>
          <option value=":history">未归属的历史</option>
          <option value=":feedback">反馈…</option>
        </optgroup>
      </select>
      {waiting > 0 && <button className="attention-count" aria-label="查看其他服务器待确认的会话" onClick={() => api.openAttention(other[0].id).catch(onError)}>{waiting}</button>}
      {update}
      <button className="icon-button" onClick={onSettings} title={`设置（${shortcutLabel},）`} aria-label="设置"><Icon name="settings" size={16} /></button>
    </div>
    {action && <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !saving) setAction(null); }}>
      <section className="dialog" role="dialog" aria-modal="true" aria-label={action.kind === "rename" ? "重命名会话" : "删除会话"} onKeyDown={(e) => { if (e.key === "Escape" && !saving) { e.stopPropagation(); setAction(null); } }}>
        <h2>{action.kind === "rename" ? "重命名会话" : "删除会话？"}</h2>
        {action.kind === "rename" ? <label>会话标题<input value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} autoFocus /></label>
          : <p>删除「{action.session.title}」的对话记录。正在运行的会话和后台任务会先停止，工作区文件会保留。</p>}
        <div className="dialog-actions"><button className="secondary" disabled={saving} onClick={() => setAction(null)}>取消</button><button className={action.kind === "delete" ? "danger" : "primary"} disabled={saving || (action.kind === "rename" && !title.trim())} onClick={save}>{action.kind === "rename" ? "保存" : "删除"}</button></div>
      </section>
    </div>}
  </aside>;
}
