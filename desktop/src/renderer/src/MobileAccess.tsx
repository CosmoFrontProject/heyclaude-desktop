import { SettingsToggle } from "./SettingsToggle";
import { useEffect, useState } from "react";
import { MOBILE_IDLE_HOURS, type Bridge, type MobileStatus } from "../../shared/types";

const api = window.heyclaude;
type Pair = Awaited<ReturnType<Bridge["mobilePairing"]>>;
const stamp = (at: number) => new Date(at).toLocaleString();
const IDLE_CHOICE: Record<number, string> = { 1: "1 小时后", 4: "4 小时后（默认）", 12: "12 小时后", 24: "24 小时后", 168: "7 天后", 0: "一直开着，不自动关闭" };
/** What "一直开着" costs, shown before the user confirms it and for as long as it is chosen. */
const NEVER_RISK = "一直开着的风险：电脑会一直在局域网和 Tailscale 上等手机连接，直到你手动关闭（换了网络时局域网那部分会停，Tailscale 会一直在）。这段时间里，拿到已配对手机（或它保存的登录凭据）的人都能看你的对话、发消息、批准操作；普通 WiFi 下流量没有加密，同一网络的人可能看到内容甚至冒充你的手机。电脑带去不信任的网络前请先关掉；手机丢了马上在下面撤销那台设备。";

export function MobileAccess() {
  const [status, setStatus] = useState<MobileStatus>();
  const [selected, setSelected] = useState("");
  const [pair, setPair] = useState<Pair>();
  const [revision, regenerate] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [confirmDevice, setConfirmDevice] = useState<string>();
  // "一直开着" is only applied after the user has read the risk and confirmed it.
  const [confirmNever, setConfirmNever] = useState(false);
  const [error, setError] = useState("");
  const host = status?.addresses.find(a => a.host === selected)?.host ?? status?.addresses[0]?.host;

  useEffect(() => {
    let active = true;
    let updated = false;
    const unsubscribe = api.onEvent(event => {
      if (event.type === "mobile_status") { updated = true; setStatus(event.status); }
    });
    void api.mobileStatus().then(s => { if (active && !updated) setStatus(s); })
      .catch(() => { if (active) setError("无法读取手机访问状态"); });
    return () => { active = false; unsubscribe(); };
  }, []);

  // 每次打开设置、换地址或重新生成，都向主进程要一个新码。连上或断开不刷新二维码。
  useEffect(() => {
    let active = true;
    setPair(undefined);
    if (!status?.enabled || !host) return;
    setError("");
    void api.mobilePairing(host).then(p => { if (active) { setNow(Date.now()); setPair(p); } })
      .catch(() => { if (active) setError("无法生成二维码，请重试"); });
    return () => { active = false; };
  }, [status?.enabled, status?.port, host, revision, status?.devices.length]);

  const remaining = pair ? Math.max(0, Math.ceil((pair.expiresAt - now) / 1000)) : 0;
  useEffect(() => {
    if (!pair) return;
    const timer = setInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at >= pair.expiresAt) clearInterval(timer);
    }, 500);
    return () => clearInterval(timer);
  }, [pair]);

  async function change(run: () => Promise<void>) {
    setBusy(true); setError("");
    try { await run(); } catch { setError("未能完成操作，请重试"); }
    finally { setBusy(false); }
  }
  return <section className="settings-mobile" aria-label="手机访问">
    <SettingsToggle label="允许手机访问" hint="只在自己家或信任的网络里打开。走 Tailscale 时流量是加密的；普通 WiFi 下同一网络的人可能看到内容。"
      checked={!!status?.enabled} disabled={!status || busy} onChange={enabled => void change(() => api.setMobileEnabled(enabled))} />
    {status && <label>没有手机连接时自动关闭<select data-testid="mobile-idle" value={confirmNever ? 0 : status.idleHours} disabled={busy} onChange={e => {
      const hours = Number(e.target.value);
      if (hours === 0) { setConfirmNever(true); return; }
      setConfirmNever(false);
      void change(() => api.setMobileIdleHours(hours));
    }}>
      {MOBILE_IDLE_HOURS.map(h => <option key={h} value={h}>{IDLE_CHOICE[h]}</option>)}
    </select></label>}
    {status && <p className="hint">这么久没有手机连着，手机访问就自己关掉。电脑换了网络时，局域网地址会停用；有 Tailscale 就继续走 Tailscale，没有就关闭。时间越长，忘记关的风险越大。</p>}
    {confirmNever && status?.idleHours !== 0 && <div className="mobile-risk" role="alert" data-testid="mobile-never-confirm">
      <p>{NEVER_RISK}</p>
      <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmNever(false)}>取消</button>
      <button type="button" className="secondary" data-testid="mobile-never-yes" disabled={busy} onClick={() => void change(async () => {
        await api.setMobileIdleHours(0); setConfirmNever(false);
      })}>我知道风险，一直开着</button>
    </div>}
    {status?.idleHours === 0 && <p className="mobile-risk" role="note" data-testid="mobile-never-note">{NEVER_RISK}</p>}
    {status?.notice && <p role="status">{status.notice}</p>}
    {status?.enabled && <>
      <label>配对地址<select value={host} onChange={e => setSelected(e.target.value)}>
        {status.addresses.map(a => <option key={a.host} value={a.host}>{a.host}（{a.kind === "tailscale" ? "Tailscale" : a.kind === "mdns" ? "本机名称" : "局域网"}）</option>)}
      </select></label>
      {pair && remaining > 0 ? <><img src={pair.qrDataUrl} width="200" height="200" alt="手机配对二维码" />
        <p className="hint">请用手机扫码，{remaining} 秒后过期。当前连接数 {status.connected}。</p></>
        : <p className="hint">{pair ? "二维码已过期" : "正在准备配对二维码"}</p>}
      <button type="button" className="secondary" onClick={() => regenerate(n => n + 1)}>重新生成</button>
    </>}
    {!!status?.devices.length && <><h4>已配对设备</h4>{status.devices.map(d => <div key={d.deviceId}>
      <strong>{d.name}</strong><p className="hint">配对于 {stamp(d.createdAt)}{d.lastSeenAt && `，最近连接于 ${stamp(d.lastSeenAt)}`}{d.lastAddress && `（${d.lastAddress}）`}</p>
      {confirmDevice === d.deviceId ? <>
        <p>确认撤销「{d.name}」的访问？再次连接需要重新扫码。</p>
        <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmDevice(undefined)}>取消</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => void change(async () => {
          await api.revokeMobileDevice(d.deviceId); setConfirmDevice(undefined);
        })}>确认撤销</button>
      </> : <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmDevice(d.deviceId)}>撤销</button>}
    </div>)}</>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
}
