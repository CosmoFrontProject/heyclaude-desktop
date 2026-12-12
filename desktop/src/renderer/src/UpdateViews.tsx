import { SettingsToggle } from "./SettingsToggle";
// Issue #15: the self-update in the window. A quiet line under the sidebar (never a dialog or a system notification)
// and a section in the settings. Every action goes through the bridge to the main process's UpdateController.
import { useEffect, useState } from "react";
import type { UpdateProgress, UpdateStatus } from "../../shared/types";
import { formatLocalTime } from "../../shared/time";
import { Icon } from "./Icon";

const api = window.heyclaude;
const errorText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

/** The status from the main process, kept current by update_status events. */
export function useUpdateStatus(): [UpdateStatus | null, (s: UpdateStatus) => void] {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  useEffect(() => {
    void api.updateStatus().then(setStatus).catch(() => {});
    return api.onEvent((e) => { if (e.type === "update_status") setStatus(e.status); });
  }, []);
  return [status, setStatus];
}

const mb = (bytes: number) => (bytes / 1024 ** 2).toFixed(0);
const percent = (p: Extract<UpdateProgress, { phase: "downloading" }>) => p.total ? Math.min(100, Math.floor(p.received / p.total * 100)) : 0;

/** What a running check is doing, in a few words. */
export function progressText(p: UpdateProgress, short = false): string {
  if (p.phase === "checking") return "正在检查有没有新版本…";
  if (p.phase === "downloading") return `正在下载新版本 ${p.version} · ${percent(p)}%` + (short ? "" : `（${mb(p.received)} / ${mb(p.total)} MB）`);
  return `正在核对 ${p.version} 的签名并试运行…`;
}

/** A thin bar: the download's share, or an indeterminate one for the other steps. */
function ProgressBar({ progress }: { progress: UpdateProgress }) {
  return progress.phase === "downloading"
    ? <progress className="update-progress" data-testid="update-progress" max={100} value={percent(progress)} />
    : <progress className="update-progress" data-testid="update-progress" />;
}

/**
 * The update icon at the bottom left, next to the settings: shown once a new version has been downloaded and checked
 * in the background (silently, without progress in the sidebar). Nothing happens until you click it.
 */
export function UpdateButton({ status, onError }: { status: UpdateStatus | null; onError: (e: unknown) => void }) {
  if (!status?.pending) return null;
  const label = `新版本 ${status.pending.version} 已准备好，点一下重启更新`;
  return <button type="button" className="icon-button update-button" data-testid="update-button" title={label} aria-label={label}
    onClick={() => api.restartToUpdate().catch(onError)}><Icon name="update" size={16} /><span className="update-badge" aria-hidden="true" /></button>;
}

/** One line under the sidebar: the newest notice ("已更新至 X" and the like). */
export function UpdateLine({ status }: { status: UpdateStatus | null }) {
  if (!status) return null;
  const notice = status.notices[status.notices.length - 1];
  if (!notice) return null;
  return <div className="update-line" role="status" data-testid="update-line" title={status.notices.join("\n")}>
    <span>{notice}</span>
    <button className="link" aria-label="知道了" onClick={() => void api.dismissUpdateNotices()}>知道了</button>
  </div>;
}

/** The settings section: version, last check, the switch, check now, and staged update. Acts at once (not on 保存). */
export function UpdateSection({ status, onStatus, onVersionTap }: { status: UpdateStatus | null; onStatus: (s: UpdateStatus) => void; onVersionTap?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!status) return null;
  const act = async (fn: () => Promise<UpdateStatus>) => {
    setBusy(true); setError(null);
    try { onStatus(await fn()); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const last = status.lastCheck;
  return <section className="update-section" aria-label="更新" data-testid="update-section">
    <h3>更新</h3>
    <p className="update-version">当前版本 <strong data-testid="update-version" onClick={onVersionTap}>{status.version}</strong>{status.release ? `（发布 ${status.release}）` : ""}{status.deviceId && <> · 本机标识 <code>{status.deviceId}</code></>}</p>
    {status.available ? <>
      <p className="hint" data-testid="update-last-check">{status.checking ? progressText(status.progress ?? { phase: "checking" }) : last ? `上一次检查：${formatLocalTime(last.at)} · ${last.text}${last.error ? `（${last.error}）` : ""}` : "还没检查过"}</p>
      {status.checking && <ProgressBar progress={status.progress ?? { phase: "checking" }} />}
      {status.pending && <p className="hint">新版本 {status.pending.version} 已准备好。</p>}
      <SettingsToggle label="自动检查并下载更新" testId="update-enabled" checked={status.enabled} disabled={busy} onChange={enabled => void act(() => api.setAutoUpdate(enabled))} />
    </> : <p className="hint" data-testid="update-unavailable">{status.reason}</p>}
    <div className="update-actions">
      <button type="button" className="secondary" data-testid="update-check" disabled={busy || status.checking || !status.available} onClick={() => void act(() => api.checkForUpdate())}>{status.checking ? "正在检查…" : "立即检查"}</button>
      {status.pending && <button type="button" className="secondary" disabled={busy} onClick={() => api.restartToUpdate().catch(e => setError(errorText(e)))}>立即重启更新</button>}
      {status.pending && <button type="button" className="link" disabled={busy} onClick={() => void act(() => api.cancelPendingUpdate())}>不换这一版</button>}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <p className="hint">只安装维护者签名、发布给这台电脑、序号比当前版本大且未过期的更新。下载后会核对大小和 SHA-256，并运行新版本自检。退出 heyClaude 时替换，新版本正常启动后删除旧版本。</p>
  </section>;
}
