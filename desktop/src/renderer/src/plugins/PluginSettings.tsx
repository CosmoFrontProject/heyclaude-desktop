import { useEffect, useRef, useState } from "react";
import { isolationFor, permissionLabel, type PluginInfo } from "../../../shared/plugins";
import { usePlugins } from "./usePlugins";
import { FlameIcon, PluginIcon } from "./PluginIcon";
import { Icon } from "../Icon";
import { pluginGuide } from "./create-guide";
import { PluginsIntro, PluginSwitchFooter } from "./PluginSwitch";

type Status = PluginInfo["status"];
type Action = "enable" | "disable" | "delete" | "disableAll" | "openFolder" | "prepareFolder";
const STATUS: Record<Status, { label: string; tone: string }> = {
  enabled: { label: "运行中", tone: "on" },
  disabled: { label: "未启用", tone: "off" },
  changed: { label: "需要重新确认", tone: "warn" },
  stopped: { label: "已停止", tone: "bad" },
};
const ORDER: Record<Status, number> = { changed: 0, stopped: 1, enabled: 2, disabled: 3 };
const mib = (kib?: number) => kib === undefined ? "—" : `${Math.round(kib / 1024)} MiB`;
const sensitive = (permission: string) => permission.startsWith("net:");
const processName = (p: PluginInfo) => isolationFor(p) === "shared" ? "共享进程" : "独立进程";
const why = (p: PluginInfo) => p.status === "changed" ? "代码或权限和你上次确认时不同，确认前不会运行。"
  : p.status === "stopped" ? `已停止：${p.reason ?? "原因未知"}` : undefined;

/** On/off switch: turning it on only asks; the plugin starts after the confirmation. */
function Toggle({ plugin, busy, safe, onAsk, onOff }: { plugin: PluginInfo; busy: boolean; safe: boolean; onAsk: () => void; onOff: () => void }) {
  const on = plugin.status === "enabled";
  return <button type="button" role="switch" aria-checked={on} aria-label={on ? `停用「${plugin.name}」` : `启用「${plugin.name}」`}
    className={`plugin-toggle${on ? " on" : ""}`} disabled={busy || (!on && (safe || !plugin.hash))}
    onClick={e => { e.stopPropagation(); if (on) onOff(); else onAsk(); }}><span /></button>;
}

export default function PluginSettings() {
  // Plugins off for this run: the intro and the switch (no plugin host to talk to).
  if (!window.heyPlugins) return <PluginsIntro />;
  return <PluginManager />;
}

function PluginManager() {
  const { list, error, setError } = usePlugins(true);
  const [confirm, setConfirm] = useState<{ id: string; remove?: boolean }>();
  const [detail, setDetail] = useState<string>();
  const [busy, setBusy] = useState(false);
  const sheetRef = useRef<HTMLDivElement>(null);
  // Focus the sheet itself (never its confirm button) so keyboard users land inside it and Esc can close it.
  useEffect(() => { sheetRef.current?.focus(); }, [confirm?.id, confirm?.remove]);
  async function action(which: Action, plugin?: PluginInfo) {
    setBusy(true);
    setError("");
    try {
      await window.heyPlugins!.action(which, plugin?.id, plugin?.hash);
      if (which === "delete") setDetail(undefined);
    } catch { setError(which === "openFolder" ? "无法打开插件目录。" : "操作未完成，请核对插件目录和当前代码后重试。"); }
    finally { setBusy(false); setConfirm(undefined); }
  }
  async function createPlugin() {
    if (!list) return;
    await action("prepareFolder");
    window.dispatchEvent(new CustomEvent("heyclaude:create-plugin", { detail: { directory: list.directory, text: pluginGuide(list.directory) } }));
  }
  async function setOfficial(on: boolean) {
    setBusy(true); setError("");
    try { await window.heyPlugins!.setOfficial("keep-warm", on); }
    catch { setError("操作未完成，请重试。"); }
    finally { setBusy(false); }
  }
  if (!list) return <p className="hint">{error || "正在读取插件目录…"}</p>;
  const plugins = [...list.plugins].sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.name.localeCompare(b.name, "zh-Hans-CN"));
  const enabled = plugins.filter(p => p.status === "enabled");
  const shared = enabled.filter(p => isolationFor(p) === "shared");
  const attention = plugins.filter(p => p.status === "changed" || p.status === "stopped");
  const current = plugins.find(p => p.id === detail);
  const asking = plugins.find(p => p.id === confirm?.id);
  const toggle = (p: PluginInfo) => <Toggle plugin={p} busy={busy} safe={list.safe} onAsk={() => setConfirm({ id: p.id })} onOff={() => void action("disable", p)} />;

  const sheet = asking && <div className="plugin-sheet-backdrop" onClick={() => !busy && setConfirm(undefined)}>
    <div ref={sheetRef} tabIndex={-1} className="plugin-sheet" role="alertdialog" aria-modal="true" aria-label={confirm?.remove ? `删除「${asking.name}」` : `确认启用「${asking.name}」`}
      onClick={e => e.stopPropagation()} onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); if (!busy) setConfirm(undefined); } }}>
      <div className="plugin-sheet-head">
        <PluginIcon id={asking.id} name={asking.name} size="lg" />
        <div><strong>{confirm?.remove ? "删除" : "启用"}「{asking.name}」？</strong><small>{asking.version} · {processName(asking)}</small></div>
      </div>
      {confirm?.remove ? <p className="plugin-sheet-text">插件文件夹和它的本地存储会移到废纸篓，可以从废纸篓找回。</p> : <>
        <p className="plugin-sheet-text">启用后它可以：</p>
        <ul className="plugin-perms">{asking.permissions.map(perm => <li key={perm} className={sensitive(perm) ? "sensitive" : undefined}>{permissionLabel(perm)}</li>)}</ul>
        <p className="plugin-sheet-note">它碰不到你的文件、命令和审批。代码哈希 <code>{asking.hash?.slice(0, 12)}</code>：以后代码有任何改动，都要再次确认才会运行。</p>
      </>}
      <div className="plugin-sheet-actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => setConfirm(undefined)}>取消</button>
        {confirm?.remove
          ? <button type="button" className="danger" disabled={busy} onClick={() => void action("delete", asking)}>确认删除</button>
          : <button type="button" className="primary" disabled={busy} onClick={() => void action("enable", asking)}>确认启用</button>}
      </div>
    </div>
  </div>;

  // Detail view of one plugin.
  if (current) {
    const status = STATUS[current.status];
    return <section className="plugin-settings">
      <button type="button" className="link plugin-back" onClick={() => setDetail(undefined)}>‹ 全部插件</button>
      <div className="plugin-detail-head" data-plugin={current.id}>
        <PluginIcon id={current.id} name={current.name} size="lg" />
        <div className="plugin-detail-title">
          <strong>{current.name}</strong>
          <span className={`plugin-state ${status.tone}`}>{status.label}</span>
          <small>版本 {current.version} · {processName(current)}</small>
        </div>
        {toggle(current)}
      </div>
      {current.description && <p className="plugin-detail-desc">{current.description}</p>}
      {why(current) && <p className={`plugin-callout ${status.tone}`}>{why(current)}</p>}
      <h4 className="plugin-section">它可以</h4>
      <ul className="plugin-perms">{current.permissions.map(perm => <li key={perm} className={sensitive(perm) ? "sensitive" : undefined}>{permissionLabel(perm)}</li>)}</ul>
      <h4 className="plugin-section">运行情况</h4>
      <dl className="plugin-facts">
        <dt>进程</dt><dd>{processName(current)}{current.status === "enabled" ? ` · ${mib(current.memoryKiB)}${isolationFor(current) === "shared" ? `（${shared.length} 个插件共用）` : ""}` : ""}</dd>
        <dt>状态栏</dt><dd>{current.status === "enabled" && current.value ? current.value.text : "—"}</dd>
        <dt>代码哈希</dt><dd><code>{current.hash?.slice(0, 12) ?? "—"}</code></dd>
      </dl>
      <h4 className="plugin-section">最近日志</h4>
      <div className="plugin-logs">{current.logs.length ? current.logs.slice(-30).map((line, i) => <div key={i}>{line}</div>) : <span>还没有日志</span>}</div>
      <div className="plugin-danger">
        <div><strong>删除插件</strong><small>移到废纸篓，可以找回</small></div>
        <button type="button" className="danger" disabled={busy} onClick={() => setConfirm({ id: current.id, remove: true })}>删除</button>
      </div>
      {error && <p className="plugin-callout bad" role="alert">{error}</p>}
      {sheet}
    </section>;
  }

  return <section className="plugin-settings">
    {list.safe && <p className="plugin-callout warn" role="status"><strong>本次以安全模式启动</strong>：没有加载任何插件，正常重启应用后恢复。</p>}
    <div className="plugin-toolbar">
      <div className="plugin-summary">
        <strong>{enabled.length + (list.official?.keepWarm ? 1 : 0)} 个运行中</strong>
        <small>官方 1 个 · 我的 {plugins.length} 个{shared.length > 0 ? ` · 共享进程 ${mib(shared.find(p => p.memoryKiB !== undefined)?.memoryKiB)}` : ""}</small>
      </div>
      <button type="button" className="primary small plugin-create" disabled={busy} onClick={() => void createPlugin()}><Icon name="plus" size={14} />创建插件</button>
      <button type="button" className="secondary small" disabled={busy} onClick={() => void action("openFolder")} title={list.directory}>打开插件目录</button>
      {/* Also clears confirmations that safe mode is not running, so it stays available whenever plugins exist. */}
      <button type="button" className="link plugin-disable-all" disabled={busy || plugins.length === 0} onClick={() => void action("disableAll")}>停用全部插件</button>
    </div>
    {error && <p className="plugin-callout bad" role="alert">{error}</p>}
    <h4 className="plugin-group">官方插件</h4>
    <div className={`plugin-official${list.official?.keepWarm ? " on" : ""}`} data-official="keep-warm">
      <span className="plugin-official-mark"><FlameIcon size={22} /></span>
      <div className="plugin-official-body">
        <div className="plugin-official-title"><strong>保热</strong><span className="plugin-official-badge">官方</span></div>
        <p>对话空闲时，在提示缓存过期前自动续上，回来接着聊不用重新付写缓存的钱。打开后，每个已启动的对话下方（输入框下面）会出现「保热」按钮，点一下只对那个对话生效。</p>
        <small>续热用的是旁路问题，不会出现在对话里；离开后保持多久由你在对话里选，最长 24 小时。</small>
      </div>
      <button type="button" role="switch" aria-checked={!!list.official?.keepWarm} aria-label={list.official?.keepWarm ? "关闭保热" : "打开保热"}
        className={`plugin-toggle${list.official?.keepWarm ? " on" : ""}`} disabled={busy || list.safe} onClick={() => void setOfficial(!list.official?.keepWarm)}><span /></button>
    </div>
    <h4 className="plugin-group">我的插件</h4>
    {attention.length > 0 && <div className="plugin-attention">
      <strong>{attention.length} 个插件需要你处理</strong>
      {attention.map(p => <button type="button" key={p.id} className="plugin-attention-row" onClick={() => setDetail(p.id)}>
        <PluginIcon id={p.id} name={p.name} size="sm" /><span>{p.name}</span><small>{STATUS[p.status].label}{p.status === "stopped" && p.reason ? `：${p.reason}` : ""}</small><i>›</i>
      </button>)}
    </div>}

    {plugins.length === 0 ? <div className="plugin-empty">
      <span className="plugin-empty-mark"><Icon name="plus" size={20} /></span>
      <strong>还没有自己的插件</strong>
      <p>点「创建插件」，会打开一个新对话，里面已经写好了插件怎么写，你在最后补上想要什么，Claude 会帮你写出来。写好的插件要你在这里确认后才会运行。</p>
      <button type="button" className="primary small plugin-create" disabled={busy} onClick={() => void createPlugin()}><Icon name="plus" size={14} />创建插件</button>
    </div> : <div className="plugin-grid" role="list" aria-label="插件列表">{plugins.map(p => {
      const status = STATUS[p.status];
      return <div key={p.id} role="listitem" className={`plugin-tile ${status.tone}`} data-plugin={p.id}>
        <button type="button" className="plugin-tile-open" aria-label={`查看「${p.name}」`} onClick={() => setDetail(p.id)} />
        <div className="plugin-tile-head">
          <PluginIcon id={p.id} name={p.name} />
          <div className="plugin-tile-title"><strong>{p.name}</strong><small>{p.version}</small></div>
          {toggle(p)}
        </div>
        <p className="plugin-tile-desc">{p.description || "没有描述"}</p>
        <div className="plugin-tile-foot">
          <span className={`plugin-state ${status.tone}`}>{status.label}</span>
          {isolationFor(p) === "dedicated" && <span className="plugin-tag" title="能联网的插件单独运行在自己的进程里">独立进程 · 可联网</span>}
          {p.status === "enabled" && p.value && <span className="plugin-tile-value" title={p.value.text}>{p.value.text}</span>}
        </div>
      </div>;
    })}</div>}
    <PluginSwitchFooter />
    {sheet}
  </section>;
}
