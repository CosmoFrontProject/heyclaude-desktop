import type { RemoteState } from "../../shared/types";

const STEPS = ["probe", "image", "deploy", "token", "start", "tunnel"] as const;
const LABELS = { probe: "检查环境", image: "准备容器镜像", deploy: "部署服务", token: "配置连接", start: "启动服务", tunnel: "建立隧道" };

export function AuthAction({ state, onLogin, onRetry, disabled }: {
  state: RemoteState; onLogin?: () => void; onRetry?: () => void; disabled?: boolean;
}) {
  if (state.authStatus === "logged-out" && onLogin) return <button type="button" className="link" disabled={disabled} onClick={onLogin}>登录 Claude</button>;
  if (state.authStatus === "unknown" && onRetry) return <button type="button" className="link" disabled={disabled} onClick={onRetry}>重试</button>;
  return null;
}

export function RemoteProgress({ state, compact = false, name, onOpen, onLogin, onRetry, disabled }: {
  state: RemoteState; compact?: boolean; name?: string; onOpen?: () => void; onLogin?: () => void; onRetry?: () => void; disabled?: boolean;
}) {
  // A preinstalled server (platform-managed) is never started by the app: it is checked, upgraded into its data root when
  // older than this app's bundle (the image's launcher switches to it), and bridged.
  const preinstalled = state.isolation === "preinstalled";
  const labels = preinstalled ? { ...LABELS, deploy: "更新服务端", start: "检查服务", tunnel: "建立桥接" } : LABELS;
  const steps = STEPS.filter((step) => step !== "image" || state.isolation === "container");
  const index = steps.indexOf(state.step as typeof STEPS[number]);
  const runtime = state.isolation === "container" ? state.runtime : undefined;
  const runtimeLabel = runtime ? `${runtime.name === "podman" ? "Podman" : "Docker"}${runtime.rootless ? " 无 root" : ""}` : state.isolation === "none" ? "直接运行" : preinstalled ? "预装服务器（平台管理）" : undefined;
  const egressLabel = state.egress === "relay" ? "中转" : "直连";
  const warning = runtime?.name === "docker" && !runtime.rootless ? "Docker 以 root 运行守护进程，docker 组成员等同 root"
    : runtime?.name === "podman" && runtime.rootless && runtime.linger === false ? "未启用 linger：完全退出服务器登录后，服务会停止。请在服务器运行 sudo loginctl enable-linger $USER。" : undefined;
  return <div className={`remote-progress ${compact ? "compact" : ""} ${state.step === "error" ? "failed" : ""}`} role="status" aria-live="polite" data-testid="remote-progress">
    {!compact && state.step !== "idle" && state.step !== "login" && <ol className="remote-steps" aria-label="连接步骤">{steps.map((step, i) => <li key={step} className={state.step === "ready" || i < index ? "done" : i === index ? "active" : ""}><span className="step-dot" />{labels[step]}</li>)}</ol>}
    <div className="remote-message">
      {/* Connected but not logged in (or not known yet) still needs the user: never the all-clear green. */}
      <span className={`dot ${state.step === "ready" && (state.authStatus === "logged-out" || state.authStatus === "unknown") ? "connecting" : state.step === "ready" ? "ready" : state.step === "error" ? "closed" : state.step === "idle" ? "idle" : "connecting"}`} />
      {name && <span className="remote-name">{name}</span>}
      <span className="remote-description">{state.message}</span>
      {runtimeLabel && <span className="remote-runtime">{runtimeLabel}</span>}
      {(state.egress || state.isolation) && <span className="remote-runtime">{egressLabel} · 出口 IP：{state.egressIp ?? "未知"}</span>}
      <AuthAction state={state} onLogin={onLogin} onRetry={onRetry} disabled={disabled} />
      {onOpen && <button type="button" className="link" onClick={onOpen}>查看服务器</button>}
    </div>
    {warning && <div className="remote-warning">{warning}</div>}
    {state.egress === "relay" && state.step === "ready" && !state.egressIp && <div className="remote-warning">出口 IP 未能测得；中转模式保持启用，不会改走直连。</div>}
  </div>;
}
