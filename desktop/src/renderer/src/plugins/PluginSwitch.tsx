import { useEffect, useState } from "react";
import { FlameIcon } from "./PluginIcon";
import { Icon } from "../Icon";
import "./plugins.css";

type State = { running: boolean; saved: boolean; forced?: boolean };

function useSwitch() {
  const [state, setState] = useState<State>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { void window.heyPluginSwitch?.get().then(setState).catch(() => setError("读不到插件开关")); }, []);
  const set = async (on: boolean) => {
    setBusy(true); setError("");
    try { await window.heyPluginSwitch!.set(on); setState(await window.heyPluginSwitch!.get()); }
    catch { setError("开关没有保存，请重试。"); }
    finally { setBusy(false); }
  };
  const relaunch = () => { setBusy(true); void window.heyPluginSwitch!.relaunch().catch(() => { setBusy(false); setError("没能重启，请手动退出再打开。"); }); };
  return { state, busy, error, set, relaunch };
}

/** The pending-restart line shared by both pages: the switch changed, the running app has not. */
function RestartNote({ state, busy, relaunch }: { state: State; busy: boolean; relaunch: () => void }) {
  if (state.saved === state.running || state.forced !== undefined) return null;
  return <div className="plugin-restart">
    <span>{state.saved ? "重启 heyClaude 后启用插件" : "重启 heyClaude 后关闭插件"}</span>
    <button type="button" className="primary small" disabled={busy} onClick={relaunch}>立即重启</button>
  </div>;
}

/** Settings → 插件 while plugins are off: what they are, and the switch. */
export function PluginsIntro() {
  const { state, busy, error, set, relaunch } = useSwitch();
  if (!state) return <p className="hint">{error || "正在读取…"}</p>;
  return <section className="plugin-settings">
    <div className="plugin-intro">
      <span className="plugin-intro-mark"><Icon name="plus" size={26} /></span>
      <div className="plugin-intro-body">
        <div className="plugin-official-title"><strong>插件</strong><span className="plugin-official-badge">实验性</span></div>
        <p>用插件给 heyClaude 加功能。打开后可以用官方插件，也可以在对话里让 Claude 帮你写自己的插件。</p>
      </div>
      <button type="button" role="switch" aria-checked={state.saved} aria-label={state.saved ? "关闭插件" : "启用插件"}
        className={`plugin-toggle${state.saved ? " on" : ""}`} disabled={busy || state.forced !== undefined} onClick={() => void set(!state.saved)}><span /></button>
    </div>
    <RestartNote state={state} busy={busy} relaunch={relaunch} />
    {state.forced !== undefined && <p className="hint">现在由环境变量 HEYCLAUDE_PLUGINS 控制，这里改不了。</p>}
    {error && <p className="plugin-callout bad" role="alert">{error}</p>}
    <ul className="plugin-features">
      <li><span className="plugin-feature-mark warm"><FlameIcon size={16} /></span>
        <div><strong>官方插件「保热」</strong><p>对话空闲时在提示缓存过期前自动续上，回来接着聊不用重新写缓存。在每个已启动的对话下方按对话开，最长保持 24 小时。</p></div></li>
      <li><span className="plugin-feature-mark"><Icon name="edit" size={16} /></span>
        <div><strong>创建自己的插件</strong><p>点一下打开一个写好说明的新对话，补上你想要什么，Claude 帮你写出来。</p></div></li>
      <li><span className="plugin-feature-mark"><Icon name="check" size={16} /></span>
        <div><strong>跑在沙箱里</strong><p>插件碰不到你的文件、命令和审批，联网只能访问它声明的网站；每个插件、每次改动都要你确认后才运行。</p></div></li>
    </ul>
    <p className="hint">实验性功能：插件的写法以后可能会变。</p>
  </section>;
}

/** Bottom of the plugins page while plugins are on: turn the whole feature off. */
export function PluginSwitchFooter() {
  const { state, busy, error, set, relaunch } = useSwitch();
  if (!state) return null;
  return <div className="plugin-switch-footer">
    <div className="plugin-danger">
      <div><strong>插件功能（实验性）</strong><small>{state.forced !== undefined ? "由环境变量 HEYCLAUDE_PLUGINS 控制" : "关闭后所有插件和保热都不再运行，重启后生效"}</small></div>
      <button type="button" role="switch" aria-checked={state.saved} aria-label={state.saved ? "关闭插件" : "启用插件"}
        className={`plugin-toggle${state.saved ? " on" : ""}`} disabled={busy || state.forced !== undefined} onClick={() => void set(!state.saved)}><span /></button>
    </div>
    <RestartNote state={state} busy={busy} relaunch={relaunch} />
    {error && <p className="plugin-callout bad" role="alert">{error}</p>}
  </div>;
}
