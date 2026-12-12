import { Icon } from "./Icon";
import { AppearanceSettings } from "./AppearanceSettings";
import { SettingsToggle } from "./SettingsToggle";
import { MobileAccess } from "./MobileAccess";
import { DEFAULT_MAX_RUNNING, MAX_RUNNING } from "../../shared/run-limit";
import { FeedbackDialog } from "./FeedbackDialog";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { type Connection, type NotificationPrefs, type RemoteState, type Settings, type SettingsPatch, type ThemeChoice } from "../../shared/types";
import { availableConnections, DEFAULT_PREINSTALLED_ROOT, NEW_SSH_SETTINGS } from "../../shared/connections";
import { RemoteProgress } from "./RemoteProgress";
import { NOTIFICATION_CATEGORIES, notificationEnabled, soundEnabled } from "../../shared/ui-prefs";
import type { UpdateStatus } from "../../shared/types";
import { UpdateSection } from "./UpdateViews";

const PluginSettings = lazy(() => import("./plugins/PluginSettings"));
const api = window.heyclaude;
const errorText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
const categories = [
  { id: "general", label: "通用", icon: "settings" },
  { id: "appearance", label: "外观", icon: "edit" },
  { id: "servers", label: "服务器", icon: "terminal" },
  { id: "files", label: "权限与文件", icon: "folder" },
  { id: "notifications", label: "通知", icon: "clock" },
  { id: "mobile", label: "手机访问", icon: "copy" },
  ...(window.heyPluginSwitch ? [{ id: "plugins", label: "插件", icon: "settings" } as const] : []),
  { id: "about", label: "关于", icon: "info" },
] as const;
type Category = typeof categories[number]["id"];
const categoryKey = "heyclaude.settingsCategory";

export function SettingsDialog({ settings, compactChat = false, onCompactChat, onSettings, initialPage, initialConnectionId, initialAdvanced = false, states = [], onClose, onSave, updateStatus = null, onUpdate = () => {} }: { settings: Settings; compactChat?: boolean; onCompactChat?: (enabled: boolean) => void; onSettings?: (s: Settings) => void; initialPage?: "servers"; initialConnectionId?: string; initialAdvanced?: boolean; states?: RemoteState[]; onClose: () => void; onSave: (p: SettingsPatch) => Promise<void>; updateStatus?: UpdateStatus | null; onUpdate?: (s: UpdateStatus) => void }) {
  const [page, setPage] = useState<Category>(() => {
    if (initialPage === "servers" || initialConnectionId || initialAdvanced) return "servers";
    return categories.find(c => c.id === window.sessionStorage?.getItem(categoryKey))?.id ?? "general";
  });
  const dialog = useRef<HTMLFormElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    dialog.current?.focus();
  }, []);
  useEffect(() => {
    window.sessionStorage?.setItem(categoryKey, page);
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [page]);
  const [connections, setConnections] = useState<Connection[]>(() => availableConnections(settings));
  const [savedConnections, setSavedConnections] = useState(connections);
  const [selected, setSelected] = useState(connections.some((c) => c.kind === "ssh" && c.id === initialConnectionId) ? initialConnectionId! : connections.find(c => c.id === settings.selectedConnectionId && c.kind === "ssh")?.id ?? connections.find(c => c.kind === "ssh")?.id ?? "");
  const [model, setModel] = useState(settings.model);
  const [maxRunning, setMaxRunning] = useState(settings.maxRunning ?? DEFAULT_MAX_RUNNING);
  const [promptSuggestions, setPromptSuggestions] = useState(settings.promptSuggestions === true);
  const [theme, setTheme] = useState<ThemeChoice>(settings.theme ?? "system");
  const [savingTheme, setSavingTheme] = useState(false);
  const [autoResume, setAutoResume] = useState(settings.autoResume !== false);
  const [autoArchive, setAutoArchive] = useState(settings.autoArchive !== false);
  const [allowBroadWorkspace, setAllowBroadWorkspace] = useState(settings.allowBroadWorkspace === true);
  const [localSkills, setLocalSkills] = useState(settings.localSkills !== false);
  const [localUi, setLocalUi] = useState(settings.localUi === true);
  const [localUiAutoVerify, setLocalUiAutoVerify] = useState(settings.localUiAutoVerify !== false);
  const [notifications, setNotifications] = useState<NotificationPrefs>(() => ({ ...Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c.id, notificationEnabled(settings.notifications, c.id)])), sound: soundEnabled(settings.notifications) }));
  const [aliases, setAliases] = useState<string[]>([]);
  const [advanced, setAdvanced] = useState(initialAdvanced);
  const loginPanel = useRef<HTMLElement>(null);
  const [code, setCode] = useState("");
  const [feedback, setFeedback] = useState(false);
  // The owner's options (run mode of SSH servers, conversations running at once) stay hidden until the version is tapped
  // 5 times in a row; the same again hides them. Display only: it changes nothing that may run.
  const [ownerOptions, setOwnerOptions] = useState(settings.ownerOptions === true);
  const [ownerNotice, setOwnerNotice] = useState<string | null>(null);
  const taps = useRef({ count: 0, at: 0 });
  function versionTap() {
    const now = Date.now();
    taps.current = { count: now - taps.current.at > 1500 ? 1 : taps.current.count + 1, at: now };
    if (taps.current.count < 5) return;
    taps.current = { count: 0, at: 0 };
    const next = !ownerOptions;
    setOwnerOptions(next);
    setOwnerNotice(next ? "已显示运行方式和“同时运行的对话”" : "已隐藏运行方式和“同时运行的对话”");
    void api.saveSettings({ ownerOptions: next }).catch((e) => setErr(errorText(e)));
  }
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const connection = connections.find((c) => c.id === selected)!;
  const saved = savedConnections.find(c => c.id === selected);
  const state = connection?.kind === "ssh" && saved?.kind === "ssh" && connection.host === saved.host && connection.isolation === saved.isolation
    ? states.find(s => s.connectionId === selected) : undefined;
  const [sharedHosts, setSharedHosts] = useState<string[][]>([]);
  // Preinstalled servers keep their data elsewhere (their own data root), not in the SSH user's ~/.heyclaude/.
  const hosts = JSON.stringify(connections.flatMap(c => c.kind === "ssh" && c.isolation !== "preinstalled" ? [c.host] : []));
  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      void api.sharedSshHosts(JSON.parse(hosts)).then(groups => { if (active) setSharedHosts(groups); }).catch(() => {});
    }, 150);
    return () => { active = false; clearTimeout(timer); };
  }, [hosts]);

  useEffect(() => {
    void api.remoteAliases().then(setAliases).catch(() => {});
  }, []);
  useEffect(() => {
    if (state?.step === "login") setAdvanced(true);
    if (page === "servers" && state?.needsCode) loginPanel.current?.scrollIntoView({ block: "nearest" });
  }, [state?.step, state?.needsCode, selected, page]);

  function select(id: string) {
    setCode(""); setErr(null); setAdvanced(false); setSelected(id);
  }
  function update(patch: { name?: string; host?: string; isolation?: "container" | "preinstalled"; preinstalledRoot?: string }) {
    if (patch.isolation === "preinstalled" && connection?.kind === "ssh" && !connection.preinstalledRoot) patch = { ...patch, preinstalledRoot: DEFAULT_PREINSTALLED_ROOT };
    if (patch.host !== undefined) setCode("");
    setConnections((all) => all.map((c) => c.id === selected ? { ...c, ...patch } : c));
  }
  function add() {
    const id = crypto.randomUUID();
    setConnections(all => [...all, { ...NEW_SSH_SETTINGS, id, name: "新服务器", hasApiKey: false, hasToken: false, kind: "ssh", host: "" }]);
    select(id);
  }
  function patch(): SettingsPatch {
    return { connections: connections.map(({ hasApiKey: _key, hasToken: _token, ...c }) => c), selectedConnectionId: selected || undefined, model, autoResume, autoArchive, promptSuggestions, maxRunning, allowBroadWorkspace, localSkills, localUi, localUiAutoVerify, notifications };
  }
  async function persist() {
    const saved = await api.saveSettings(patch());
    const profiles = availableConnections(saved);
    setConnections(profiles); setSavedConnections(profiles);
  }
  async function action(fn: () => Promise<unknown>, saveFirst = true) {
    setBusy(true); setErr(null);
    try { if (saveFirst) await persist(); await fn(); }
    catch (e) { setErr(errorText(e)); }
    finally { setBusy(false); }
  }
  async function save(e: React.FormEvent) {
    e.preventDefault();
    await action(() => onSave(patch()), false);
  }
  function login() {
    setAdvanced(true);
    void action(() => api.authLogin(selected));
  }
  async function changeTheme(choice: ThemeChoice) {
    const previous = theme;
    setTheme(choice);
    setSavingTheme(true);
    setErr(null);
    try {
      const saved = await api.saveSettings({ theme: choice });
      onSettings?.(saved);
    }
    catch (e) { setTheme(previous); setErr(errorText(e)); }
    finally { setSavingTheme(false); }
  }
  return <div className="overlay" onMouseDown={(e) => { if (!busy && e.target === e.currentTarget) onClose(); }}>
    <form ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="settings-heading" className="dialog connection-dialog" onSubmit={save} onKeyDown={e => {
      if (e.key === "Tab") {
        const controls = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled, select:enabled, summary"))
          .filter(el => el.getClientRects().length > 0);
        const first = controls[0], last = controls.at(-1);
        if (e.shiftKey && (e.target === first || e.target === e.currentTarget)) { e.preventDefault(); last?.focus(); }
        else if (!e.shiftKey && e.target === last) { e.preventDefault(); first?.focus(); }
      }
      if (e.key === "Escape" && !busy && !e.nativeEvent.isComposing) { e.preventDefault(); onClose(); }
    }}>
      <header className="settings-header"><h2 id="settings-heading">设置</h2>
        <button type="button" className="settings-close" aria-label="关闭设置" disabled={busy} onClick={onClose}>×</button>
      </header>
      <div className="settings-body">
        <div className="settings-nav" role="tablist" aria-orientation="vertical" aria-label="设置分类">
          {categories.map((c, index) => <button key={c.id} type="button" role="tab" id={`tab-${c.id}`}
            aria-selected={page === c.id} aria-controls="settings-panel" title={c.label} aria-label={c.label}
            onClick={() => setPage(c.id)} onKeyDown={e => {
              const step = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -1, ArrowRight: 1 }[e.key];
              if (!step) return;
              e.preventDefault();
              const next = categories[(index + step + categories.length) % categories.length];
              setPage(next.id);
              e.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[id="tab-${next.id}"]`)?.focus();
            }}><Icon name={c.icon} size={17} /><span>{c.label}</span></button>)}
        </div>
        <div ref={scroll} className="connection-scroll" id="settings-panel" role="tabpanel" aria-labelledby={`tab-${page}`}>
          <div className="connection-heading"><h3>{categories.find(c => c.id === page)?.label}</h3>
            {page === "servers" && <button type="button" className="link" disabled={busy} onClick={add}>＋ 添加 SSH</button>}
          </div>
          {page === "plugins" && <Suspense fallback={null}><PluginSettings /></Suspense>}
          {page === "servers" && <>
            {selected ? <div className="connection-list" aria-label="服务器列表">{connections.filter(c => c.kind === "ssh").map((c) => <button type="button" key={c.id} disabled={busy} className={`connection-choice ${c.id === selected ? "selected" : ""}`} aria-pressed={c.id === selected} onClick={() => select(c.id)}><span>{c.name}</span><small>{c.host || "SSH"}</small></button>)}</div> : <p className="hint">还没有 SSH 连接。</p>}
            {sharedHosts.map(group => <p className="hint" key={group[0]}>「{connections.filter(c => c.kind === "ssh" && group.includes(c.host)).map(c => c.name).join("」、「")}」共用同一 SSH 主机的 ~/.heyclaude/。这些连接共用服务器上的 Claude 登录。</p>)}
            {connection?.kind === "ssh" && <><fieldset disabled={busy} className="connection-fields">
              <label>名称<input value={connection.name} onChange={(e) => update({ name: e.target.value })} maxLength={120} /></label>
              <label>SSH 主机<input value={connection.host} onChange={(e) => update({ host: e.target.value })} list="ssh-aliases" placeholder="my-server 或 user@host:22" spellCheck={false} autoComplete="off" /></label>
              <datalist id="ssh-aliases">{aliases.map((a) => <option key={a} value={a} />)}</datalist>
              <p className="hint">使用系统 SSH 和已有密钥。首次连接或密钥需要口令时，请先在终端运行 ssh &lt;主机&gt; 完成确认。</p>
              {ownerOptions && <label>运行方式<select data-testid="isolation-select" value={connection.isolation === "preinstalled" ? "preinstalled" : "container"} onChange={(e) => update({ isolation: e.target.value === "preinstalled" ? "preinstalled" : "container" })}>
                <option value="container">容器（应用部署和启动）</option>
                <option value="preinstalled">预装服务器（平台管理）</option>
              </select></label>}
              {ownerOptions && connection.isolation === "preinstalled" && <>
                <label>数据目录<input data-testid="preinstalled-root" value={connection.preinstalledRoot ?? DEFAULT_PREINSTALLED_ROOT} onChange={(e) => update({ preinstalledRoot: e.target.value })} placeholder={DEFAULT_PREINSTALLED_ROOT} spellCheck={false} autoComplete="off" /></label>
                <p className="hint">服务器上已经装好并由平台运行的 HeyClaude（例如平台管理的容器）。应用不启动、不停止它，也不碰容器，不需要端口转发；服务端比本机附带的旧时，应用把新版本装进数据目录，由镜像里的启动器换用。跳板请在 ~/.ssh/config 里用 ProxyJump 配置。服务无应答，或提示镜像里的 Node.js 过旧时，请联系平台换镜像。</p>
              </>}
            </fieldset>
            <div className="connection-actions">
              <button type="button" className="secondary" disabled={busy} onClick={() => void action(() => api.connectServer(selected))}>保存并连接</button>
              {/* Issue #62: never automatic; restarting ends every session on that server. */}
              {state?.serviceUnresponsive && <button type="button" className="secondary" data-testid="restart-service" disabled={busy}
                onClick={() => { if (confirm("重启这台服务器上的受管服务？服务器上正在运行和断线等待接回的会话都会结束，本机记录保留，之后可从记录继续。")) void action(() => api.restartService(selected), false); }}>重启服务</button>}
            </div>
            <details key={selected} open={advanced} onToggle={e => setAdvanced(e.currentTarget.open)}>
              <summary>高级</summary>
              <p className="hint">服务器上的 Claude 登录由同一台服务器的同一 Linux 用户共用，换电脑或添加连接后仍可使用。订阅额度只供本人使用。</p>
              <div className="connection-actions">
                <button type="button" className="secondary" disabled={busy || state?.step === "login"} onClick={login}>登录 Claude</button>
                <button type="button" className="link" disabled={busy} onClick={() => void action(() => api.authLogout(selected))}>退出登录</button>
                {state?.step === "login" && <button type="button" className="link" disabled={busy} onClick={() => { setCode(""); void action(() => api.authCancel(selected), false); }}>取消登录</button>}
              </div>
              {(state?.loginUrl || state?.needsCode) && <section ref={loginPanel} className="claude-login" aria-label="完成 Claude 登录">
                <strong>完成 Claude 登录</strong>
                {state.loginUrl && <><p>在你选择的设备或浏览器中打开这个链接完成登录，再把授权码粘贴到下面</p><code className="login-url">{state.loginUrl}</code><button type="button" className="secondary" onClick={() => void action(() => navigator.clipboard.writeText(state.loginUrl!), false)}>复制链接</button></>}
                {state.needsCode && <><label>授权码<input type="password" value={code} onChange={(e) => setCode(e.target.value)} placeholder="粘贴浏览器显示的授权码" autoComplete="off" spellCheck={false} /></label><button type="button" className="primary" disabled={!code.trim() || busy} onClick={() => { const value = code; setCode(""); void action(() => api.authCode(selected, value), false); }}>提交授权码</button></>}
                <p className="hint">授权码只发送给该服务器上的 Claude CLI，登录凭据不传回本机。</p>
              </section>}

              <button type="button" className="link" data-testid="open-log-folder" disabled={busy} onClick={() => void action(() => api.openLogFolder(selected), false)}>打开日志文件夹</button>
              <p className="hint">connection.log 记录 SSH 步骤和每次会话连接的起止、断开方和关闭码，只有元数据，不含 token、密钥和消息内容。</p>
            </details>
            <div className="connection-maintenance"><button type="button" className="link" disabled={busy} onClick={() => { const rest = connections.filter((c) => c.id !== selected); setConnections(rest); select(rest.find(c => c.kind === "ssh")?.id ?? ""); }}>移除此连接</button><p className="hint">移除后，这台服务器的本机记录仍保留在应用数据目录的 servers/{selected}/，可手动删除。会话可在“未归属的历史”查看。</p></div></>}
            {connection?.kind === "ssh" && state && <RemoteProgress state={state} onLogin={login} onRetry={() => void action(() => api.authStatus(selected), false)} disabled={busy} />}
          </>}
          {page === "general" && <>
            <label className="settings-row">对话模型<input value={model} onChange={e => setModel(e.target.value)} placeholder="留空用服务器默认" disabled={busy} /></label>
            <SettingsToggle label="启动时自动接上上次打开的会话" hint="关闭后，下次启动会进入开始页。" checked={autoResume} testId="auto-resume-toggle" disabled={busy} onChange={setAutoResume} />
            <SettingsToggle label="自动归档不用的会话" hint="超过 14 天没有交互的会话收进侧栏最下面的“已归档”。置顶和正在使用的不动；记录不删，再发消息就回到普通列表。"
              checked={autoArchive} testId="auto-archive-toggle" disabled={busy} onChange={setAutoArchive} />
            <SettingsToggle label="显示回复建议" hint="下次连接生效。默认关闭：生成建议每轮会多一次请求、把整段对话再读一遍，大部分命中提示缓存，但对话很长时会多用不少额度。"
              checked={promptSuggestions} testId="prompt-suggestions-toggle" disabled={busy} onChange={setPromptSuggestions} />
            {ownerOptions && <label className="settings-row"><span>同时运行的对话<small className="hint">所有服务器共用这个上限，空闲会话不占名额。</small></span><select data-testid="max-running" value={maxRunning} disabled={busy} onChange={e => setMaxRunning(Number(e.target.value))}>
              {Array.from({ length: MAX_RUNNING }, (_, i) => <option key={i + 1}>{i + 1}</option>)}
            </select></label>}
          </>}
          {page === "appearance" && <AppearanceSettings theme={theme} saving={savingTheme} onTheme={changeTheme}
            compact={compactChat} onCompact={enabled => onCompactChat?.(enabled)} />}
          {page === "files" && <>
            <SettingsToggle label="允许把家目录或更大的目录当工作区" hint="默认只开放项目目录。即使开启，包含应用数据目录或 ~/.config/heyclaude 的目录仍不能作为工作区；请另选项目文件夹。"
              checked={allowBroadWorkspace} disabled={busy} onChange={setAllowBroadWorkspace} />
            <SettingsToggle label="把本机技能（~/.claude/skills）告诉 Claude" hint="开启后，技能的名称和简介会发给服务器，Claude 可以读取这个文件夹里的文件（只读），输入 / 可以选用。新会话生效；关闭后不再发送，也不能读取。"
              checked={localSkills} testId="local-skills-toggle" disabled={busy} onChange={setLocalSkills} />
            <SettingsToggle label="让 Claude 看界面（预览和窗口截图，默认关闭）" hint="开启后，Claude 可以在预览窗口里打开本机的网页和网页游戏，截图、点击、看控制台，也可以按标题截取一个本机窗口。关闭后对话里没有这些工具。新会话生效，已开着的对话重新连接后生效。"
              checked={localUi} testId="local-ui-toggle" disabled={busy} onChange={setLocalUi} />
            <SettingsToggle label="改完界面后自动验证" hint="开启后，Claude 改了界面代码会自己起预览、看报错和画面，确认没问题再结束这一轮（会多用一些时间和额度）。关闭后只在你要求时才看界面。"
              checked={localUi && localUiAutoVerify} testId="local-ui-verify-toggle" disabled={busy || !localUi} onChange={setLocalUiAutoVerify} />
          </>}
          {page === "notifications" && <>
            {NOTIFICATION_CATEGORIES.map(c => <SettingsToggle key={c.id} label={c.label} hint={c.hint} testId={`notify-${c.id}`}
              checked={notifications[c.id] !== false} disabled={busy} onChange={enabled => setNotifications(n => ({ ...n, [c.id]: enabled }))} />)}
            <SettingsToggle label="提示音" hint="完成、失败和定时任务响一种声音，等确认和提问响另一种；上面关掉的类别不响。正在看的会话也响。" testId="notify-sound"
              checked={notifications.sound !== false} disabled={busy} onChange={enabled => setNotifications(n => ({ ...n, sound: enabled }))} />
            <p className="hint">正在看的会话不弹通知；只有等你回答的会话会标在 Dock 图标上。点通知只会切到那个会话，不会批准任何操作。Claude 用“发送通知”工具发的通知另算，不受这里控制。</p>
          </>}
          <div hidden={page !== "mobile"}><MobileAccess /></div>
          <div hidden={page !== "about"}>
            <UpdateSection status={updateStatus} onStatus={onUpdate} onVersionTap={versionTap} />
            {ownerNotice && <p className="hint" role="status" data-testid="owner-notice">{ownerNotice}</p>}
            <div className="settings-row"><span>问题与建议</span><button type="button" className="secondary" disabled={busy} onClick={() => setFeedback(true)}>反馈</button></div>
          </div>
        </div>
      </div>
      {err && <div className="form-error" role="alert">{err}</div>}
      <div className="dialog-actions">{["appearance", "mobile", "about"].includes(page) && <span className="hint">这一页的改动立即生效</span>}<button type="button" className="secondary" disabled={busy} onClick={onClose}>关闭</button><button type="submit" className="primary" disabled={busy}>{busy ? "处理中…" : "保存"}</button></div>
    </form>
    {feedback && <FeedbackDialog onClose={() => setFeedback(false)} />}
  </div>;
}
