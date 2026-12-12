import { shortcutKey } from "./host-ui";
import { MemoryCard } from "./MemoryCard";
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TerminalRunner, useTerminalVisible } from "./terminal-visibility";
import { concreteEffort } from "../../shared/effort";
// The embedded terminal (xterm) loads the first time it is opened.
const TerminalPanel = lazy(() => import("./TerminalPanel"));
import type { AuthMode, ChatItem, EffortLevel, Connection, FileChange, MainEvent, Mode, RemoteState, SpaceActivity, SessionMeta, SessionView, Settings, ToolItem, UserItem } from "../../shared/types";
import { AUTH_MESSAGE, availableConnections, connectionSummary, settingsNeedSetup, updateRemoteStates, visibleRemoteState } from "../../shared/connections";
import { AuthAction, RemoteProgress } from "./RemoteProgress";
import { Message } from "./Message";
import { HeldPeerCard, HeldPeerHistory } from "./HeldPeerMessage";
import { isHeldPeerItem, type HeldPeerItem } from "../../shared/peer-messages";
import { NextStepCard, ReviewSession, TodoPanel } from "./InteractionCard";
import { ToolCard } from "./ToolCard";
import { SettingsDialog } from "./SettingsDialog";
import { TasksDialog } from "./TasksDialog";
import { Icon, QueueClock } from "./Icon";
import type { FirstMessage, StartRestore } from "../../shared/types";
import { Sidebar, folderName } from "./Sidebar";
import { Composer, type ComposerHandle } from "./Composer";
import { useDraft } from "./draft";
import { SideQuestionCard } from "./SideQuestionCard";
import { SidePane, type PaneTab } from "./SidePane";
import { OperationGroup } from "./OperationGroup";
import { compactionText, deliveryNote, duration, groupOperations, workingLabel, reuseEntries, turnBlocks, turnSideQuestionsText, turnUsageText, type PresentationEntry } from "./presentation";
import { FindContext, NO_FIND, findItems, useRevealed, type FindState } from "./find";
import { FindBar } from "./FindBar";
import { FileMenu } from "./FileMenu";
import { ForkActions } from "./ForkMenu";
import type { FileMenu as FileMenuHandler, OpenFile } from "./Message";
import { ScrollFollow } from "./follow";
import type { ToolGroup } from "./toolGroups";
import { renderStats } from "./renderStats";
import { UpdateButton, UpdateLine, useUpdateStatus } from "./UpdateViews";

import { ThumbnailWorkspace } from "./ToolThumbnail";
import { cacheStats, cacheTtlMs } from "./cache-stats";
import { CacheExpiry } from "./CacheExpiry";
import { applyStartDraft, useCreatePluginRequests, type StartDraft } from "./plugins/start-draft";
import { SessionCost } from "./SessionCost";
import { SessionHeader } from "./SessionHeader";

const api = window.heyclaude;
const EMPTY: SessionView = { meta: null, items: [], status: "idle", live: false };
const SUGGESTIONS = ["解释这个项目的结构", "运行测试并修复失败", "找出 TODO 并整理成清单"];

export function App() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [activity, setActivity] = useState<SpaceActivity[]>([]);
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [storedView, setView] = useState<SessionView>(EMPTY);
  const [settingsDialog, setSettingsDialog] = useState<{ initialPage?: "servers"; initialConnectionId?: string; initialAdvanced?: boolean } | null>(null);
  const [showTasks, setShowTasks] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [pane, setPane] = useState<PaneTab | null>(null);
  const [remoteStates, setRemoteStates] = useState<RemoteState[]>([]);
  const connections = settings ? availableConnections(settings) : [];
  const selected = connections.find(c => c.id === settings?.selectedConnectionId) ?? connections[0];
  const visibleId = storedView.meta ? storedView.meta.connectionId : selected?.id;
  const visibleConnection = connections.find(c => c.id === visibleId);
  const visibleState = visibleRemoteState(remoteStates, visibleId);
  const memory = visibleConnection?.kind === "ssh" && visibleState?.step === "ready" ? visibleState.memory : undefined;
  const view = memory ? { ...storedView, aux: { tasks: [], ...storedView.aux, memory } } : storedView;
  const needsAuth = visibleState?.authStatus === "unknown" || visibleState?.authStatus === "logged-out";
  const remoteState = visibleState && visibleState.step !== "idle" && (visibleState.step !== "ready" || needsAuth) ? visibleState : undefined;
  const [starting, setStarting] = useState(false);
  const [folders, setFolders] = useState<Record<string, string>>({});
  const [focusRequest, setFocusRequest] = useState(0);
  const startLock = useRef(false);
  const connectionIds = JSON.stringify(connections.map(c => c.id));
  const [updateStatus, setUpdateStatus] = useUpdateStatus();
  const appRoot = useRef<HTMLDivElement>(null);
  const [compactChat, setCompactChat] = useState(() => storage()?.getItem(COMPACT_CHAT_KEY) === "true");
  const [sidebarWidth, setSidebarWidth] = useState<number | undefined>(() => {
    const saved = Number(storage()?.getItem(SIDEBAR_WIDTH_KEY));
    return Number.isFinite(saved) && saved >= SIDEBAR_MIN && saved <= SIDEBAR_MAX ? saved : undefined;
  });
  const searchRef = useRef<HTMLInputElement>(null);
  // Stable across renders (issue #19): it reaches every row, and a new function each time defeated their memo.
  const fail = useCallback((e: unknown) => {
    const message = String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
    if (message !== "服务器内存不足") setToast(message);
  }, []);
  const setMode = useCallback((mode: Mode) => { api.setMode(mode).catch(fail); }, [fail]);
  const openServerSettings = (initialConnectionId?: string, initialAdvanced = false) => setSettingsDialog({ initialPage: "servers", initialConnectionId, initialAdvanced });

  function login() {
    if (visibleConnection?.kind !== "ssh") return;
    openServerSettings(visibleConnection.id, true);
    void api.authLogin(visibleConnection.id).catch(fail);
  }
  function retryAuth() {
    if (visibleConnection?.kind === "ssh") void api.authStatus(visibleConnection.id).catch(fail);
  }
  useEffect(() => {
    void Promise.allSettled([api.getSettings().then(setSettings).catch(fail), api.listSessions().then(setSessions).catch(fail), api.spaceActivity().then(setActivity).catch(fail), api.getView().then(setView).catch(fail)])
      .then(() => api.takeStateWarnings()).then((warnings) => { if (warnings.length) setToast(warnings.join("\n")); }).catch(fail);
    return api.onEvent((e: MainEvent) => {
      if (e.type === "view") setView(v => ({ ...e.view, items: [...e.view.items],
        promptSuggestion: e.view.live && e.view.status === "ready" && v.meta?.localId === e.view.meta?.localId ? v.promptSuggestion : undefined }));
      else if (e.type === "prompt_suggestion") setView(v => v.live && v.status === "ready" && v.meta?.localId === e.localId ? { ...v, promptSuggestion: { text: e.text } } : v);
      else if (e.type === "status") setView((v) => ({ ...v, status: e.status, promptSuggestion: undefined, ...(e.meta ? { meta: e.meta } : {}), ...(e.live !== undefined ? { live: e.live } : {}) }));
      else if (e.type === "sessions") { setSessions(e.sessions); setActivity(e.activity); }
      else if (e.type === "settings") setSettings(e.settings);
      else if (e.type === "remote_state") setRemoteStates((states) => updateRemoteStates(states, e.state));
      else if (e.type === "connection_restored") setToast("已重新连接");
      else if (e.type === "state_warning" || e.type === "link_notice") setToast(e.message);
      else if (e.type === "aux") setView((v) => ({ ...v, aux: e.aux }));
      else if (e.type === "item") setView((v) => {
        const i = v.items.findIndex((x) => x.id === e.item.id);
        const items = i < 0 ? [...v.items, e.item] : v.items.map((x, j) => (j === i ? e.item : x));
        return { ...v, items, promptSuggestion: e.item.kind === "user" ? undefined : v.promptSuggestion };
      });
    });
  }, []);
  useEffect(() => {
    let active = true;
    for (const id of JSON.parse(connectionIds) as string[]) {
      void api.remoteState(id).then(state => {
        if (active) setRemoteStates(states => states.some(s => s.connectionId === id) ? states : [...states, state]);
      }).catch(fail);
    }
    return () => { active = false; };
  }, [connectionIds, fail]);
  useEffect(() => {
    const online = () => { void api.networkOnline().catch(fail); };
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, []);
  // Like Claude Desktop: switching to another app closes open menus (the native popovers do not do this themselves).
  useEffect(() => {
    const blur = () => document.querySelectorAll<HTMLElement>(":popover-open").forEach(p => p.hidePopover());
    window.addEventListener("blur", blur);
    return () => window.removeEventListener("blur", blur);
  }, []);
  useEffect(() => { if (toast) { const t = setTimeout(() => setToast(null), 5000); return () => clearTimeout(t); } }, [toast]);
  useEffect(() => { document.title = view.meta ? `${view.meta.title} · heyClaude` : "heyClaude"; }, [view.meta?.title]);

  const recent = [...new Set([...sessions].sort((a, b) => b.updatedAt - a.updatedAt).map(s => s.workspace))];
  const defaultWorkspace = view.meta?.workspace ?? folders[selected?.id ?? ""] ?? recent[0] ?? settings?.lastWorkspace;
  function chooseFolder(dir: string) {
    if (selected) setFolders(prev => ({ ...prev, [selected.id]: dir }));
  }
  // Issue #84: a new conversation that did not start reopens the start page in its own folder.
  useEffect(() => { if (view.startRestore) chooseFolder(view.startRestore.workspace); }, [view.startRestore?.key]);
  async function start(first: FirstMessage) {
    if (!selected || startLock.current) throw new Error("请稍候再试");
    startLock.current = true;
    setStarting(true);
    try {
      const dir = defaultWorkspace ?? await api.pickWorkspace();
      if (!dir) throw new Error("请选择工作文件夹");
      await api.newSession(dir, selected.id, first);
      chooseFolder(dir);
    } finally { startLock.current = false; setStarting(false); }
  }
  function selectConnection(id: string) {
    if (!settings) return;
    void api.saveSettings({ selectedConnectionId: id }).catch(error => {
      fail(error);
      void api.getSettings().then(setSettings).catch(fail);
    });
  }
  // Plugins only: "创建插件" opens the start page in the plugin folder with the guide in the composer.
  const draftRequest = useCreatePluginRequests(dir => { chooseFolder(dir); setSettingsDialog(null); setShowTasks(false); void api.showStart().catch(fail); });
  function showStart() {
    if (defaultWorkspace) chooseFolder(defaultWorkspace);
    setSettingsDialog(null); setShowTasks(false);
    setFocusRequest(n => n + 1);
    void api.showStart().catch(fail);
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (shortcutKey(e) && !e.altKey) {
        if (e.key.toLowerCase() === "n") { e.preventDefault(); showStart(); }
        if (e.key === ",") { e.preventDefault(); setSettingsDialog({}); }
        if (e.key === "\\") { e.preventDefault(); setPane((p) => p ? null : view.archive ? "background" : "changes"); }
      } else if (e.key === "Escape" && view.live && view.status === "busy" && !document.querySelector(".overlay, :popover-open")) {
        e.preventDefault(); void api.interrupt().catch(fail);
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [defaultWorkspace, selected?.id, view.live, view.status, view.archive]);

  return <div className={compactChat ? "app compact-chat" : "app"} ref={appRoot} style={sidebarWidth ? { ["--sidebar-width" as string]: `${sidebarWidth}px` } : undefined}>
    <SidebarResizer root={appRoot} width={sidebarWidth} onWidth={setSidebarWidth} />
    <Sidebar key={selected?.id} selectedConnectionId={selected?.id} activity={activity} onSelect={selectConnection} sessions={sessions} selected={view.meta?.id} ready={!!settings} searchRef={searchRef}
      onStart={showStart} states={remoteStates} connections={connections} onSettings={() => setSettingsDialog({})} onTasks={() => setShowTasks(true)} onError={fail}
      prefs={settings?.sidebar} onNotice={setToast} footer={<UpdateLine status={updateStatus} />} update={<UpdateButton status={updateStatus} onError={fail} />}
      onPrefs={settings ? (sidebar) => { setSettings({ ...settings, sidebar }); api.saveSettings({ sidebar }).then(setSettings).catch(fail); } : undefined} />
    <main className="main">
      <div className="drag" />
      {!settingsDialog && remoteState && <div className="remote-status-bar"><RemoteProgress state={remoteState} compact
        name={visibleConnection?.name ?? view.meta?.connectionName} onLogin={login} onRetry={retryAuth} onOpen={visibleConnection ? () => openServerSettings(visibleConnection.id) : undefined} /></div>}
      {view.memoryLow && selected && <MemoryCard numbers={view.memoryLow} sessions={sessions.filter(s => s.connectionId === selected.id)}
        onClose={id => api.disconnectSession(id, selected.id)} onRetry={() => api.retrySession(selected.id)} onError={fail} />}
      {view.meta ? <Conversation key={JSON.stringify([view.archive, view.meta.connectionId, view.meta.localId ?? view.meta.id])} view={view} serverName={visibleConnection?.name ?? view.meta.connectionName} authMode={visibleConnection?.authMode} mode={view.aux?.mode ?? settings?.mode ?? "auto"}
        onMode={setMode} onError={fail} onRestart={showStart} pane={pane} setPane={setPane} onNotice={setToast} />
        : <Welcome key={selected?.id} focusRequest={focusRequest} draftRequest={draftRequest} restore={view.startRestore} recent={recent} onFolder={chooseFolder} model={settings?.model ?? ""} effort={settings?.effort} mode={settings?.mode ?? "auto"} aux={view.aux} onError={fail} connections={connections} selected={selected} states={remoteStates} workspace={defaultWorkspace} starting={starting}
          needsSetup={!!settings && settingsNeedSetup(settings)} onStart={start} onSettings={() => openServerSettings(selected?.id)}
          onSelect={selectConnection} onLogin={login} onRetry={retryAuth} />}
    </main>
    {settingsDialog && settings && <SettingsDialog compactChat={compactChat} onSettings={setSettings} onCompactChat={enabled => {
      setCompactChat(enabled);
      storage()?.setItem(COMPACT_CHAT_KEY, String(enabled));
    }} settings={settings} states={remoteStates} {...settingsDialog} updateStatus={updateStatus} onUpdate={setUpdateStatus} onClose={() => setSettingsDialog(null)} onSave={async (p) => { const s = await api.saveSettings(p); setSettings(s); setSettingsDialog(null); }} />}
    {showTasks && <TasksDialog key={selected?.id} onClose={() => setShowTasks(false)} lastWorkspace={settings?.lastWorkspace} onOpenSession={(id) => { setShowTasks(false); api.openSession(id).catch(fail); }} />}
    {toast && <div className="toast" role="alert" onClick={() => setToast(null)}>{toast}</div>}
  </div>;
}

const pickerStatus = (state?: RemoteState) => {
  switch (state?.step) {
    case "ready": return state.authStatus ? AUTH_MESSAGE[state.authStatus] : "已连接";
    case "error": return "出错";
    case undefined: case "idle": return "未连接";
    case "login": return "需要登录";
    default: return "连接中";
  }
};

function Welcome({ connections, selected, states, workspace, recent, onFolder, starting, needsSetup, onStart, onSettings, onSelect, onLogin, onRetry, model, effort, mode, aux, focusRequest, draftRequest, restore, onError }: {
  connections: Connection[]; selected?: Connection; states: RemoteState[]; workspace?: string; recent: string[];
  /** Issue #84: a new conversation that did not start, opened from the sidebar: its message goes back in the box. */
  restore?: StartRestore;
  onLogin: () => void; onRetry: () => void;
  starting: boolean; needsSetup: boolean; model: string; effort?: EffortLevel; mode: Mode; aux?: SessionView["aux"]; focusRequest: number; draftRequest?: StartDraft;
  onStart: (first: FirstMessage) => Promise<void>; onSettings: () => void; onSelect: (id: string) => void;
  onFolder: (dir: string) => void; onError: (error: unknown) => void;
}) {
  const [choice, setChoice] = useState<Partial<Pick<FirstMessage, "model" | "effort" | "mode">>>({});
  const [menu, setMenu] = useState(false);
  const [servers, setServers] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const composer = useRef<ComposerHandle>(null);
  useEffect(() => { if (focusRequest) composer.current?.focus(); }, [focusRequest]);
  useEffect(() => applyStartDraft(composer.current, draftRequest), [draftRequest?.n]);
  // Issue #83: the start page keeps one draft per server, text and images, like a conversation's.
  const draft = useDraft(composer, "start", selected?.id, !!selected);
  useEffect(() => {
    if (!restore) return;
    composer.current?.restoreMessage(restore.text, restore.images);
    composer.current?.focus();
    onError(new Error(`这条消息上次没能开始新会话：${restore.error}`));
  }, [restore?.key]);
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setMenu(false); };
    const blur = () => setMenu(false);
    document.addEventListener("mousedown", close);
    window.addEventListener("blur", blur);
    return () => { document.removeEventListener("mousedown", close); window.removeEventListener("blur", blur); };
  }, [menu]);
  const folders = [...new Set([...(workspace ? [workspace] : []), ...recent])].slice(0, 8);
  // Model and effort start as the last ones the user picked (settings); the effort is always a level the model offers.
  const chosenModel = choice.model ?? model;
  const offered = aux?.model?.models?.find((m) => m.id === chosenModel || m.resolved === chosenModel)?.efforts;
  const options = { model: chosenModel, effort: concreteEffort(choice.effort ?? effort, offered), mode: choice.mode ?? mode };
  const state = visibleRemoteState(states, selected?.id);
  const canStart = !!selected && !needsSetup && !starting;
  return <div className="welcome">
    <div className="welcome-center">
      {state?.authStatus && <div className="welcome-auth" role="status">
        <span>{AUTH_MESSAGE[state.authStatus]}</span>
        <AuthAction state={state} onLogin={onLogin} onRetry={onRetry} />
      </div>}
      {needsSetup && <button className="primary" onClick={onSettings}>{selected ? "配置服务器" : "添加服务器"}</button>}</div>
    <fieldset className="composer-wrap" disabled={!selected || starting}>
      <Composer ref={composer} welcome filesTarget={workspace ? { workspace } : undefined} onEnvironment={() => { setMenu(!menu); setServers(false); }} view={{ ...EMPTY, status: "ready", live: canStart, aux: {
        // Images go with the first message; a server too old for them gets the text and a note (LiveSession.sendPrompt).
        tasks: [], images: true, memory: aux?.memory, subscription: selected?.authMode === "claude-login" ? aux?.subscription : undefined, commands: aux?.commands, localSkills: aux?.localSkills,
        model: { model: options.model || "默认模型", effort: options.effort, models: aux?.model?.models, canSwitch: true } } }}
        mode={options.mode} onMode={mode => setChoice(c => ({ ...c, mode }))} onModel={m => setChoice(c => ({ ...c, ...m }))}
        files={[]} onError={onError} onSend={(text, images) => onStart({ ...options, text, ...(images.length ? { images } : {}) })}
        onDraftChange={draft.onText} onImagesChange={draft.onImages}
        environment={<div className="environment" ref={root} onKeyDown={e => { if (e.key === "Escape") setMenu(false); }}>
          <button className="environment-trigger" aria-expanded={menu} aria-label="工作文件夹" title={workspace}
            onClick={() => { setMenu(!menu); setServers(false); }}><Icon name="folder" size={15} />{workspace ? folderName(workspace) : "选择文件夹"}</button>
          {menu && <div className="environment-menu" role="dialog" aria-label="选择环境">
            {folders.map(dir => <button key={dir} title={dir} onClick={() => { onFolder(dir); setMenu(false); }}><Icon name="folder" size={15} /><span>{folderName(dir)}</span>{dir === workspace && <Icon name="check" size={15} />}</button>)}
            <button onClick={() => { setMenu(false); void api.pickWorkspace().then(dir => { if (dir) onFolder(dir); }).catch(onError); }}>选择其他文件夹…</button>
            <button className="choose-server" aria-expanded={servers} onClick={() => setServers(!servers)}>选择服务器 <Icon name="down" size={14} /></button>
            {servers && connections.map(c => <button key={c.id} title={connectionSummary(c)} onClick={() => { onSelect(c.id); setMenu(false); }}>
              <span>{c.name}<small>{connectionSummary(c)} · {pickerStatus(visibleRemoteState(states, c.id))}</small></span>{selected?.id === c.id && <Icon name="check" size={15} />}</button>)}
          </div>}
        </div>} />
    </fieldset>
  </div>;
}

export function Conversation({ view, mode, onMode, onError, onRestart, pane, setPane, onNotice, serverName, authMode }: {
  view: SessionView; mode: Mode; onMode: (m: Mode) => void; onError: (e: unknown) => void; onRestart: () => void; serverName?: string;
  /** Issue #63: how the conversation's server signs in, for what the cost figure means. */
  authMode?: AuthMode;
  pane: PaneTab | null; setPane: (p: PaneTab | null) => void; onNotice?: (message: string) => void;
}) {
  const [files, setFiles] = useState<string[]>([]);
  const [changes, setChanges] = useState<FileChange[]>([]);
  const [filePath, setFilePath] = useState<string | null>(null);
  const [fileLine, setFileLine] = useState<number | undefined>();
  const [newOutput, setNewOutput] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(new ScrollFollow()).current;
  const composer = useRef<ComposerHandle>(null);
  const busy = view.status === "busy";
  const reconnecting = view.status === "reconnecting";
  const working = busy || (reconnecting && view.aux?.turnStartedAt !== undefined);
  // Issue #19: rows whose items did not change keep their entry objects, so their memoised components skip rendering.
  const previousEntries = useRef<PresentationEntry[]>([]);
  const entries = useMemo(() => (previousEntries.current = reuseEntries(previousEntries.current, groupOperations(view.items))), [view.items]);
  const blocks = useMemo(() => turnBlocks(entries), [entries]);
  const ttl = cacheTtlMs(authMode);
  const cache = useMemo(() => cacheStats(view.items, ttl, view.aux?.context?.usedTokens), [view.items, ttl, view.aux?.context?.usedTokens]);
  const revision = view.items.filter((i): i is ToolItem => i.kind === "tool").map((i) => `${i.id}:${i.status}:${i.undone}`).join("|");
  const sessionId = view.meta!.id;
  const terminalShown = useTerminalVisible(view.archive ? undefined : sessionId);
  const runInTerminal = useCallback((code: string) => import("./terminal-store").then((m) => m.runInTerminal(sessionId, code)), [sessionId]);
  // Path lookups for every word of every message: a Set, kept while the list is unchanged.
  const fileSet = useMemo(() => new Set(files), [files]);
  const workspace = view.aux?.worktree?.path ?? view.meta!.workspace;

  const thumbnailWorkspace = useMemo(() => view.archive ? null : { id: sessionId, cwd: workspace }, [view.archive, sessionId, workspace]);
  useEffect(() => {
    let active = true;
    if (view.archive) return;
    const timer = setTimeout(() => {
      void api.listWorkspaceFiles(sessionId).then((r) => { if (active) setFiles((old) => sameList(old, r) ? old : r); }).catch((e) => { if (active) onError(e); });
      void api.listChanges(sessionId).then((r) => { if (active) setChanges(r); }).catch((e) => { if (active) onError(e); });
    }, 160);
    return () => { active = false; clearTimeout(timer); };
  }, [sessionId, revision, view.aux?.worktree?.path]);

  useEffect(() => {
    const el = scroller.current;
    if (el && follow.following) { follow.toBottom(el); setNewOutput(false); }
    else if (el) setNewOutput(true);
  }, [view.items, view.aux?.todos]);
  useEffect(() => {
    const el = scroller.current;
    if (!el?.firstElementChild) return;
    const observer = new ResizeObserver(() => { if (follow.following) follow.toBottom(el); });
    observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, []);
  const pending = view.items.some((i) => i.kind === "tool" && i.status === "awaiting");
  const workingTitle = useMemo(() => {
    if (!working) return "";
    const turn = view.items.slice(view.items.findLastIndex(item => item.kind === "turn") + 1);
    return workingLabel({ pending, preparing: view.aux?.preparing,
      active: turn.filter((item): item is ToolItem => item.kind === "tool" && (item.status === "running" || item.status === "pending")),
      compacting: turn.some(item => item.kind === "compaction" && item.state === "running") });
  }, [working, pending, view.items, view.aux?.preparing]);
  const running = view.aux?.tasks.filter((t) => t.status === "running").length ?? 0;
  const openFile = useCallback<OpenFile>((path, line) => { setFilePath(path); setFileLine(line); setPane("files"); }, [setPane]);
  const [fileMenu, setFileMenu] = useState<Parameters<FileMenuHandler>[0] | null>(null);
  const showFileMenu = useCallback<FileMenuHandler>((target) => setFileMenu(target), []);
  const closeFileMenu = useCallback(() => setFileMenu(null), []);
  const notice = useCallback((message: string) => onNotice?.(message), [onNotice]);
  // Issue #21: a live conversation, or a saved one whose transcript the server still keeps, can be forked.
  const canFork = view.live || view.resumeAvailable === true;

  // ---- issues #20, #83: the draft of this session (text and images), kept on this computer by the main process ----
  const draft = useDraft(composer, sessionId, view.meta?.connectionId, !view.archive);
  const flushDraft = draft.flush;
  const send = useCallback((text: string, images: Uint8Array[]) => {
    follow.resume(scroller.current);
    // Sending clears the box (an empty draft removes the saved one); a failed send puts the text back, and saves it again.
    return api.send(text, images.length ? images : undefined, view.meta?.localId);
  }, []);

  // ---- issue #20: find in the conversation (⌘F) ----
  const [find, setFind] = useState<string | null>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const previousReveal = useRef<ReadonlySet<string>>(new Set());
  const findState = useMemo<FindState>(() => {
    if (find === null || !find.trim()) return NO_FIND;
    const next = findItems(view.items, find);
    const before = previousReveal.current;
    // Same rows as before: keep the same set, so rows reading it do not re-render for every streamed piece.
    const reveal = before.size === next.size && [...next].every((id) => before.has(id)) ? before : next;
    previousReveal.current = reveal;
    return { query: find, reveal };
  }, [find, view.items]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (shortcutKey(e) && !e.altKey && e.key.toLowerCase() === "f" && !document.querySelector(".overlay")) {
        e.preventDefault();
        setFind((f) => f ?? "");
        requestAnimationFrame(() => { findInput.current?.focus(); findInput.current?.select(); });
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);
  const toBottom = () => { follow.resume(scroller.current); setNewOutput(false); };
  const touchY = useRef<number | null>(null);
  const lastItem = view.items.at(-1);
  // As in Claude: a turn's time and 复制 sit under its last reply only, once the turn is over; text between tool calls has none.
  let replyEnd: string | undefined;
  const renderEntry = (entry: PresentationEntry) => entry.kind === "operations" ? <OperationGroup key={entry.id} tools={entry.tools} live={view.live} onError={onError} />
    : entry.item.kind === "next_step" ? <NextStepCard key={entry.item.id} card={entry.item} onError={onError}
      enabled={view.live && view.aux?.activeNextStep === entry.item.id && view.aux?.queueAhead === undefined && (view.status === "ready" || busy && !!view.aux?.queueMessages)} />
    : <Item lossLabel={cache.losses.get(entry.item.id)?.label} lossTitle={cache.losses.get(entry.item.id)?.title} key={entry.item.id} item={entry.item} tools={entry.children} live={view.live} files={fileSet} workspace={workspace} onFile={view.archive ? () => {} : openFile} onFileMenu={view.archive ? undefined : showFileMenu} onError={onError}
      last={busy && (entry.item.kind === "thinking" || entry.item.kind === "assistant") && entry.item === lastItem} replyEnd={entry.item.id === replyEnd} sessionId={sessionId} origin={view.meta?.connectionId} canFork={canFork} onNotice={notice} />;
  return <ReviewSession.Provider value={view.meta?.localId}><TerminalRunner.Provider value={view.archive ? undefined : runInTerminal}><div className="conversation">
    <SessionHeader view={view.autoResuming ? { ...view, status: "ready" } : view} pane={pane} setPane={setPane} changes={changes.length} serverName={serverName} pending={pending}
      status={pending && !reconnecting ? "需要确认" : statusText(view)} onError={onError} notice={notice}
      onFind={() => { setFind(f => f ?? ""); requestAnimationFrame(() => findInput.current?.focus()); }} />
    <ThumbnailWorkspace.Provider value={thumbnailWorkspace}>
    <FindContext.Provider value={findState}>
    <div className="conversation-body"><div className="conversation-main">
      {find !== null && <FindBar query={find} onQuery={setFind} onClose={() => setFind(null)} root={column} scroller={scroller} inputRef={findInput}
        revision={findState} onJump={() => { follow.following = false; }} />}
      <div className="messages" ref={scroller}
        onScroll={(e) => { if (follow.scrolled(e.currentTarget)) setNewOutput(false); }}
        onWheel={(e) => { if (e.deltaY < 0) follow.upward(e.currentTarget); }}
        onTouchStart={(e) => { touchY.current = e.touches[0]?.clientY ?? null; }}
        onTouchMove={(e) => { const y = e.touches[0]?.clientY; if (y !== undefined && touchY.current !== null && y > touchY.current) follow.upward(e.currentTarget); touchY.current = y ?? null; }}>
        <div className="column" ref={column}>
          {!view.archive && !view.items.length && <div className="conversation-empty"><div className="mark">✳</div><h2>从哪里开始？</h2><div className="suggestions">{SUGGESTIONS.map((s) => <button key={s} onClick={() => { composer.current?.setDraft(s); composer.current?.focus(); }}>{s}<span>↗</span></button>)}</div></div>}
          {view.meta?.startedBy && <span className="session-link">由「{view.meta.startedBy.title}」启动</span>}
          {view.meta?.forkedFrom && !view.archive && <button className="session-link" title="打开原会话"
            onClick={() => void api.openSession(view.meta!.forkedFrom!.id).catch(onError)}>原会话 · {view.meta.forkedFrom.title}<span>›</span></button>}
          {blocks.map((block, b) => { replyEnd = busy && b === blocks.length - 1 ? undefined : (block.entries.findLast((e) => e.kind === "item" && e.item.kind === "assistant") as Extract<PresentationEntry, { kind: "item" }> | undefined)?.item.id; return <div key={block.key} className={`turn-block${block.settled ? " settled" : ""}`} data-testid="turn-block">{block.entries.map(renderEntry)}</div>; })}
          {!!view.aux?.todos?.length && <TodoPanel todos={view.aux.todos} />}
          {view.aux?.queueAhead !== undefined ? <div className="queued-turn">
            <QueueClock ahead={view.aux.queueAhead} />
            <button className="link" onClick={() => {
              flushDraft();
              void api.cancelQueued(view.meta!.localId!, view.aux!.queueTicket!).then(result => {
                if (!result) return;
                if (result.text) composer.current?.restoreDraft(result.text);
                if (result.droppedImages) notice("请重新粘贴图片后再发送。");
              }).catch(onError);
            }}>取消</button>
          </div> : working && <Working key={view.aux?.turnStartedAt} startedAt={view.aux?.turnStartedAt} label={workingTitle} />}
        </div>
      </div>
      {newOutput && <button className="back-to-bottom" data-testid="back-to-bottom" onClick={toBottom}>↓ 回到底部</button>}
      {/* Reconnecting a saved conversation is silent: the composer is there at once and sends once the session is live. */}
      {view.live || view.autoResuming || view.resumeOnSend ? <div className="composer-wrap" data-testid={view.autoResuming ? "resuming" : undefined}>
        <ReconnectBanner offlineSince={view.aux?.offlineSince} reconnecting={reconnecting} />
        <div className="composer-status">
          {(running > 0 || !!view.aux?.wakeup || !!view.aux?.backgroundAgents?.length) && <button className="background-chip" data-testid="background-chip" onClick={() => setPane("background")}><span className="dot busy" />{[
            view.aux?.backgroundAgents?.length ? `${view.aux.backgroundAgents.length} 个后台子任务` : "",
            running > 0 ? `${running} 个后台任务` : "", view.aux?.wakeup ? "已预约唤醒" : ""].filter(Boolean).join(" · ")}<span>↗</span></button>}
        </div>
        {view.live && <PendingReview mode={mode} planBypass={view.aux?.planReturnsToBypass} items={view.items} onError={onError} />}
        {view.live && view.aux?.side && <SideQuestionCard card={view.aux.side} localId={view.meta?.localId} onError={onError} />}
        <SessionCost items={view.items} authMode={authMode} cache={cache} />
        <CacheExpiry view={view} lastTurn={cache.lastTurn} ttl={ttl} price={cache.latestPrice} onNew={onRestart} onError={onError} />
        <Composer ref={composer} view={view} mode={mode} onMode={view.live ? onMode : () => {}} onError={onError} files={files} onSend={send}
          onDraftChange={draft.onText} onImagesChange={draft.onImages}
          onQueue={(text, images) => api.queueNext(text, images.length ? images : undefined, view.meta?.localId)}
          onContinue={() => { follow.resume(scroller.current); api.continueTurn().catch(onError); }} />
      </div> : <div className="readonly-footer"><SessionCost items={view.items} authMode={authMode} cache={cache} /><div className="readonly-bar">{view.archive ? "未归属的历史，仅供查看。" : "这是保存的对话记录。"}
        {view.resumeAvailable && !view.memoryLow && <button className="link" data-testid="continue-session" onClick={() => void api.continueSession(sessionId, view.meta?.connectionId).catch(onError)}>重试接续</button>}
        <button className="link" onClick={onRestart}>在这个文件夹新建会话</button></div></div>}
      {terminalShown && <Suspense fallback={null}><TerminalPanel sessionId={sessionId} onError={onError} /></Suspense>}
    </div>
      {pane && (!view.archive || pane === "background") && <SidePane tab={pane} onTab={setPane} onClose={() => setPane(null)} view={view} changes={changes} files={files} filePath={filePath} fileLine={fileLine} onFile={openFile} revision={revision} onError={onError} />}
    </div>
    </FindContext.Provider>
    </ThumbnailWorkspace.Provider>
    {fileMenu && <FileMenu sessionId={sessionId} target={fileMenu} onClose={closeFileMenu} onError={onError} onNotice={notice} />}
  </div></TerminalRunner.Provider></ReviewSession.Provider>;
}

function sameList(a: string[], b: string[]) { return a.length === b.length && a.every((v, i) => v === b[i]); }

export function ReconnectBanner({ offlineSince, reconnecting }: { offlineSince?: number; reconnecting: boolean }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    setVisible(false);
    if (!reconnecting) return;
    const wait = Math.max(0, (offlineSince ?? Date.now()) + 10_000 - Date.now());
    const timer = setTimeout(() => setVisible(true), wait);
    return () => clearTimeout(timer);
  }, [offlineSince, reconnecting]);
  return visible && reconnecting ? <div className="reconnect-banner" role="status" data-testid="reconnect-banner"><span className="dot reconnecting" />连接暂时中断，正在重试。草稿和待确认操作已保留。</div> : null;
}

/**
 * Issue #67: after the card in the dock changes (the previous one was decided, withdrawn, or the user paged), its
 * buttons ignore clicks this long, so a double click or a click aimed at the previous card cannot decide one the user
 * has not seen. Every card in the dock puts its first button at the same place.
 */
export const APPROVAL_ARM_MS = 600;

export function PendingReview({ items, mode, planBypass, onError }: { mode?: Mode; planBypass?: boolean; items: ChatItem[]; onError: (e: unknown) => void }) {
  const pending = items.filter((item): item is ToolItem | HeldPeerItem => item.kind === "tool" && item.status === "awaiting" || isHeldPeerItem(item) && item.held === "waiting");
  const [selected, setSelected] = useState<string | null>(null);
  // Issue #67: the card on screen stays until it is decided or withdrawn. A card that becomes pending meanwhile goes
  // behind it, even when it comes earlier in the conversation, instead of taking its place under the pointer.
  const current = pending.find((item) => item.id === selected) ?? pending[0];
  const currentId = current?.id;
  const [armedId, setArmedId] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (!currentId) return;
    setSelected(currentId);
    const timer = setTimeout(() => setArmedId(currentId), APPROVAL_ARM_MS);
    return () => clearTimeout(timer);
  }, [currentId]);
  if (!current) return null;
  const item = current;
  const index = pending.indexOf(item);
  const arming = armedId !== item.id;
  const parent = item.kind === "tool" && item.parentId ? items.find((i) => i.id === item.parentId && i.kind === "tool") as ToolItem | undefined : undefined;
  return <section className="approval-dock" data-testid="approval-dock" aria-label="需要确认">
    <div className="approval-dock-head"><span className="pending-dot" /><strong>需要确认 · {pending.length} 项</strong>{parent && <span className="dock-parent">子任务：{String(parent.input.description ?? "未命名")}</span>}<span className="dock-pages">{index + 1}/{pending.length}</span>
      {pending.length > 1 && <><button data-testid="approval-dock-prev" aria-label="上一项" disabled={index === 0} onClick={() => setSelected(pending[index - 1].id)}>‹</button><button data-testid="approval-dock-next" aria-label="下一项" disabled={index === pending.length - 1} onClick={() => setSelected(pending[index + 1].id)}>›</button></>}
    </div>
    {/* The fieldset disables every button while arming; the capture handler also drops a click that still arrives. */}
    <fieldset className={`approval-dock-body${arming ? " arming" : ""}`} disabled={arming} data-arming={arming ? "true" : undefined}
      onClickCapture={(event) => { if (arming) { event.preventDefault(); event.stopPropagation(); } }}>
      {pending.map((p) => <div key={p.id} data-tool-id={p.id} hidden={p.id !== item.id} data-testid={p.id === item.id ? "approval-dock-active" : undefined}>{p.kind === "tool"
        ? <ToolCard item={p} live presentation="dock" onError={onError} />
        : <HeldPeerCard item={p} bypass={mode === "bypass" || !!planBypass} plan={mode === "plan"} onError={onError} />}</div>)}
    </fieldset>
  </section>;
}

function Working({ startedAt, label }: { startedAt?: number; label: string }) {
  const [now, setNow] = useState(Date.now);
  const fallbackStart = useRef(now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  return <div className="working-indicator" data-testid="working" role="status" aria-label={label} title={label}>
    <span className="thinking" aria-hidden="true"><span /><span /><span /></span>
    <time>{duration(now - (startedAt ?? fallbackStart.current))}</time>
  </div>;
}
/** Under a user message: “排队中 / 已送达 / 可能没有送达” and the resend link (issue #17). Resending is not an approval. */
export function DeliveryNote({ item, live, onError }: { item: UserItem; live: boolean; onError: (e: unknown) => void }) {
  const note = deliveryNote(item);
  if (!note) return null;
  return <div className={`delivery-note ${note.warn ? "warn" : ""}`} data-testid="delivery-note" title={note.hint}>{note.text}
    {live && note.resend && <button className="link" data-testid="resend" onClick={() => void api.resendMessage(item.id).catch(onError)}>重新发送</button>}</div>;
}
const EVENT_LABEL = { "background-task": "后台任务", monitor: "监视器", wakeup: "唤醒", session: "其他对话" } as const;

function EventItem({ id, source, text }: { id: string; source: keyof typeof EVENT_LABEL; text: string }) {
  const [userOpen, setOpen] = useState(false);
  const revealed = useRevealed(id);
  const open = userOpen || revealed;
  const [first, ...rest] = text.split("\n");
  // Monitor events: show the first output line right in the header, so short events need no click.
  const inline = source === "monitor" && first.endsWith(":") && rest.length ? rest[0] : "";
  const more = inline ? rest.slice(1) : rest;
  return (
    <div className={`event-msg ${source}`}>
      <button className="event-head" onClick={() => setOpen(!open)} aria-expanded={open} disabled={!more.length}>
        <span className="event-src">{EVENT_LABEL[source]}</span>
        <span className="event-first">{first}{inline && <code> {inline}</code>}</span>
        {more.length > 0 && <span className="event-more">{open ? "收起" : `+${more.length} 行`}</span>}
      </button>
      {open && <pre>{more.join("\n")}</pre>}
    </div>
  );
}

/** Issue #18: readable thinking, folded to one line; it is the API's summary, not instructions or intent. */
export function ThinkingItem({ id, text, streaming }: { id?: string; text: string; streaming: boolean }) {
  const [userOpen, setOpen] = useState(false);
  const revealed = useRevealed(id);
  const open = userOpen || revealed;
  const first = text.trim().split("\n")[0] ?? "";
  return <div className="thinking-msg" data-testid="thinking">
    <button className="thinking-head" onClick={() => setOpen(!open)} aria-expanded={open}>
      <span className="thinking-label">{streaming ? "思考中" : "思考"}</span>
      {!open && <span className="thinking-first">{first}</span>}
      <span className="thinking-toggle">{open ? "收起" : "展开"}</span>
    </button>
    {open && <div className="thinking-body">{text.trim()}</div>}
  </div>;
}

/** One row; memoised (issue #19), so a streamed piece re-renders only the row it changed. */
const Item = memo(function Item({ item, lossLabel, lossTitle, tools, live, files, workspace, onFile, onFileMenu, onError, last, replyEnd, sessionId, origin, canFork, onNotice }: { item: ChatItem; lossLabel?: string; lossTitle?: string; tools: ToolGroup[]; live: boolean; files: ReadonlySet<string>; workspace: string; onFile: OpenFile; onFileMenu?: FileMenuHandler; onError: (e: unknown) => void;
  /** The row still being written: thinking, or the reply text the pieces are arriving in. */
  last?: boolean;
  /** The last reply of a finished turn: the only assistant text with the time and 复制 row. */
  replyEnd?: boolean;
  sessionId?: string; origin?: string; canFork?: boolean; onNotice?: (message: string) => void }) {
  renderStats.items++;
  switch (item.kind) {
    case "user": return <><Message text={item.text} role="user" files={files} workspace={workspace} onOpenFile={onFile} onFileMenu={onFileMenu} onError={onError} at={item.at}
      images={item.images} imagesUnsent={item.imagesUnsent}
      // Issue #21: only a message Claude Code took into a turn is in its transcript under this ID.
      actions={canFork && sessionId && item.delivery === "delivered" ? <ForkActions sessionId={sessionId} origin={origin} messageId={item.id} editable={!item.continued} onError={onError} onNotice={onNotice} /> : undefined} />
      <DeliveryNote item={item} live={live} onError={onError} /></>;
    case "assistant": return <Message text={item.text} files={files} workspace={workspace} onOpenFile={onFile} onFileMenu={onFileMenu} onError={onError} at={item.at} tools={replyEnd} streaming={!!last} />;
    case "tool": return <ToolCard item={item} tools={tools} live={live} presentation="history" onError={onError} />;
    case "turn": return <div className={`turn-end ${item.subtype === "success" ? "" : "warn"}`}>
      {item.subtype !== "success" && `本轮结束：${({ error_during_execution: "执行出错", error_max_turns: "达到轮数限制", interrupted: "已中断" } as Record<string, string>)[item.subtype] ?? item.subtype} · `}
      <span className="turn-metrics" tabIndex={0} aria-label="本轮用量">{[item.durationMs == null ? null : duration(item.durationMs), item.costUsd == null ? (item.costUnknown ? "费用未知" : null) : `$${item.costUsd.toFixed(4)}`].filter(Boolean).join(" · ")}
      {item.usage && <span className="turn-usage" data-testid="turn-usage" title={turnUsageText(item.usage).title}>{item.durationMs != null || item.costUsd != null ? " · " : ""}{turnUsageText(item.usage).text}</span>}
      {!!item.sideQuestions && <span className="turn-side-questions" data-testid="turn-side-questions" title={turnSideQuestionsText(item.sideQuestions).title}>{item.durationMs != null || item.costUsd != null || item.costUnknown || item.usage ? " · " : ""}{turnSideQuestionsText(item.sideQuestions).text}</span>}{!!item.keepWarms && <span className="turn-keep-warms" title="保热：空闲时为续上提示缓存多发的请求，费用算在这一轮里。">{" · "}含 {item.keepWarms} 次保热</span>}</span>
      {lossLabel && <span className="cache-loss-tag" title={lossTitle}>{lossLabel}</span>}
    </div>;
    case "thinking": return <ThinkingItem id={item.id} text={item.text} streaming={!!last} />;
    case "compaction": return <div className={`compaction-divider ${item.state}`} role="separator" data-testid="compaction"><span>{compactionText(item)}</span></div>;
    case "error": return <div className="error-msg">{item.message}</div>;
    // Records saved before 2026-11-20 still carry the old "context restored" notice; restoring is silent now.
    case "notice": return item.message === "已从 Claude Code 的会话记录恢复上下文" ? null : <div className="notice-msg">{item.message}</div>;
    case "event": return isHeldPeerItem(item) ? <HeldPeerHistory item={item} /> : <EventItem id={item.id} source={item.source} text={item.text} />;
  }
});
const COMPACT_CHAT_KEY = "heyclaude.compactChat";
const SIDEBAR_WIDTH_KEY = "heyclaude.sidebarWidth", SIDEBAR_MIN = 180, SIDEBAR_MAX = 480;
/** The window's localStorage; absent in the render tests, which run without a browser. */
const storage = () => typeof localStorage === "undefined" ? undefined : localStorage;

/** The sidebar's right edge: drag to resize (kept on this computer), double-click for the default width. */
function SidebarResizer({ root, width, onWidth }: { root: React.RefObject<HTMLDivElement | null>; width?: number; onWidth: (w: number | undefined) => void }) {
  const [dragging, setDragging] = useState(false);
  const current = () => width ?? root.current?.querySelector<HTMLElement>(".sidebar")?.offsetWidth ?? 224;
  return <div className={`sidebar-resizer${dragging ? " dragging" : ""}`} role="separator" aria-orientation="vertical" aria-label="调整侧栏宽度"
    data-testid="sidebar-resizer"
    onDoubleClick={() => { storage()?.removeItem(SIDEBAR_WIDTH_KEY); onWidth(undefined); }}
    onPointerDown={(e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const handle = e.currentTarget, start = e.clientX, from = current();
      handle.setPointerCapture(e.pointerId);
      setDragging(true);
      document.body.classList.add("resizing-sidebar");
      let next = from;
      const move = (m: PointerEvent) => { next = Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, from + m.clientX - start))); onWidth(next); };
      const up = () => {
        handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", up); handle.removeEventListener("pointercancel", up);
        setDragging(false);
        document.body.classList.remove("resizing-sidebar");
        if (next !== from) storage()?.setItem(SIDEBAR_WIDTH_KEY, String(next));
      };
      handle.addEventListener("pointermove", move); handle.addEventListener("pointerup", up); handle.addEventListener("pointercancel", up);
    }} />;
}

function statusText(v: SessionView) {
  // Silent reconnection (see the composer below): shown as the connected session it is about to be.
  if (v.autoResuming) return "已连接";
  if (!v.live) return "已保存";
  return { idle: "", connecting: "连接中", reconnecting: "重新连接中…", ready: "已连接", busy: "工作中", closed: "已断开" }[v.status];
}
