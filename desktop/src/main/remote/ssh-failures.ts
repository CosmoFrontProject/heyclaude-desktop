import http from "node:http";
import type net from "node:net";

/**
 * `ssh -O forward` only makes the master listen locally; sshd decides when a connection arrives.
 * So a tunnel counts as up only after the managed server answered through it (issue #12, item 2).
 */
export type TunnelProbe =
  | { kind: "ok" }
  /** Nothing listens on our local port: the master did not install the forward. */
  | { kind: "refused" }
  /** The local connection was accepted, then closed or reset before any HTTP response. */
  | { kind: "closed" }
  | { kind: "timeout" }
  /** Something answered, but not the server instance this connection started or found. */
  | { kind: "unexpected"; detail: "status" | "body" | "identity" };

export interface ExpectedServer { pid: number; startedAt: string }

/**
 * Timeouts allow for a slow SSH login: a preinstalled server's bridge, and every exec on Windows (no multiplexing), log
 * in again for each connection, which takes 7–11 s through a jump host on a slow line. The old 5 s / 2.5 s limits kept
 * reporting “访问服务器状态接口超时” there.
 */
export function probeTunnel(port: number, token: string, expected: ExpectedServer, timeoutMs = 30_000): Promise<TunnelProbe> {
  return requestStatus(port, token, expected, timeoutMs).then(({ probe }) => probe);
}

/** The /status answer of the expected server instance through the tunnel, for health checks; undefined otherwise. */
export function readTunnelStatus(port: number, token: string, expected: ExpectedServer, timeoutMs = 15_000): Promise<Record<string, unknown> | undefined> {
  return requestStatus(port, token, expected, timeoutMs).then(({ probe, status }) => probe.kind === "ok" ? status : undefined);
}

function requestStatus(port: number, token: string, expected: ExpectedServer, timeoutMs: number): Promise<{ probe: TunnelProbe; status?: Record<string, unknown> }> {
  return new Promise((resolve) => {
    let settled = false, socket: net.Socket | undefined;
    // After a parse error the request is already destroyed but its socket is not; close both so no channel stays open.
    const finish = (probe: TunnelProbe, status?: Record<string, unknown>) => { if (settled) return; settled = true; clearTimeout(timer); request.destroy(); socket?.destroy(); resolve({ probe, status }); };
    const request = http.request({ host: "127.0.0.1", port, path: "/status", method: "GET", agent: false, headers: { Authorization: `Bearer ${token}` } }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { body += chunk; if (body.length > 65536) finish({ kind: "unexpected", detail: "body" }); });
      response.on("error", () => finish({ kind: "unexpected", detail: "body" }));
      response.on("end", () => {
        if (response.statusCode !== 200) return finish({ kind: "unexpected", detail: "status" });
        let value: any;
        try { value = JSON.parse(body); } catch { return finish({ kind: "unexpected", detail: "body" }); }
        finish(value?.pid === expected.pid && value?.startedAt === expected.startedAt ? { kind: "ok" } : { kind: "unexpected", detail: "identity" }, value);
      });
    });
    request.on("socket", (value) => { socket = value; });
    const timer = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
    request.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") finish({ kind: "refused" });
      else if (String(error.code ?? "").startsWith("HPE_")) finish({ kind: "unexpected", detail: "body" });
      else finish({ kind: "closed" });
    });
    request.end();
  });
}

/** bridge_refused: a preinstalled server's bridge program refused an unsafe data root or socket (remote/index.ts buildBridge). */
export type TunnelFailureReason = "forward_refused" | "no_listener" | "wrong_service" | "tunnel_timeout" | "tunnel_closed" | "bridge_refused";
export interface TunnelFailure { reason: TunnelFailureReason; message: string }
export interface TunnelFailureInput {
  probe: Exclude<TunnelProbe, { kind: "ok" } | { kind: "refused" }>;
  /** What the ControlMaster wrote to stderr after the probe connected. */
  stderr: string;
  /** Unix socket forward (`-L port:/path`) rather than TCP. */
  socket: boolean;
  /** The same server instance still answers on the server side (over an ssh exec), if that was checked. */
  remoteAnswering?: boolean;
}

/** Master stderr evidence, as printed by OpenSSH (checked against sshd 10.2p1 in remote-sshd.test.ts). */
export function tunnelStderrHint(stderr: string): "refused" | "no_listener" | "open_failed" | undefined {
  // `AllowTcpForwarding no`, `PermitOpen`, `DisableForwarding` on TCP: "open failed: administratively prohibited: open failed".
  if (/administratively prohibited/i.test(stderr)) return "refused";
  // TCP target without a listener: "open failed: connect failed: Connection refused".
  if (/connect failed: (connection refused|no such file or directory)/i.test(stderr)) return "no_listener";
  // Unix socket targets: sshd sends the same "connect failed: open failed" for `AllowStreamLocalForwarding no`
  // and for a socket nobody listens on, so this needs the server-side check to tell apart.
  if (/channel \d+: open failed/i.test(stderr)) return "open_failed";
}

/** Needs `remoteAnswering` to tell a refused socket forward from a missing listener. */
export function tunnelNeedsRemoteCheck(input: Pick<TunnelFailureInput, "probe" | "stderr">): boolean {
  if (input.probe.kind !== "closed") return false;
  const hint = tunnelStderrHint(input.stderr);
  return hint === undefined || hint === "open_failed";
}

export function classifyTunnelFailure(input: TunnelFailureInput): TunnelFailure {
  const option = input.socket ? "AllowStreamLocalForwarding" : "AllowTcpForwarding";
  const refused: TunnelFailure = { reason: "forward_refused", message: `服务器的 sshd 拒绝了这条转发（可能设置了 ${option} no 或 DisableForwarding yes，也可能被 Match 规则限制）；请在服务器的 sshd_config 中为这个用户允许${input.socket ? " Unix socket" : " TCP"} 转发后重试` };
  const missing: TunnelFailure = { reason: "no_listener", message: `隧道已建立，但服务器上没有进程在监听 heyClaude 服务的${input.socket ? " socket" : "端口"}（服务可能刚刚退出）；稍后会重新检查，仍失败请查看服务器上的 ~/.heyclaude/logs/server.log` };
  if (input.probe.kind === "unexpected") {
    return { reason: "wrong_service", message: input.probe.detail === "status"
      ? "隧道另一端回答的不是本服务：状态接口拒绝了这个连接的凭据；请检查服务器上是否有别的程序占用了 heyClaude 的 socket 或端口"
      : "隧道另一端回答的不是本服务（进程编号或启动时间与服务器记录不符）；请检查服务器上是否有别的程序占用了 heyClaude 的 socket 或端口" };
  }
  const hint = tunnelStderrHint(input.stderr);
  if (hint === "refused") return refused;
  if (hint === "no_listener") return missing;
  if (input.probe.kind === "timeout") return { reason: "tunnel_timeout", message: "经 SSH 隧道访问服务器状态接口超时；请检查网络后重试" };
  if (input.remoteAnswering === true) return refused;
  if (input.remoteAnswering === false) return missing;
  return { reason: "tunnel_closed", message: `隧道连接被关闭：可能是服务器的 sshd 拒绝转发（${option} no），也可能是服务器上没有进程在监听；请检查后重试` };
}

/** Failures that retrying alone cannot fix: someone has to change the server. */
export function isDefinitiveTunnelFailure(reason: unknown): boolean {
  return reason === "forward_refused" || reason === "wrong_service" || reason === "bridge_refused";
}

/**
 * Issue #22: why ssh itself failed, from its stderr (OpenSSH wording, checked against OpenSSH 9/10 on macOS and Linux).
 * One table for the master, multiplexed remote commands and the tunnel checks above. `retry` says whether trying again
 * unchanged can help; `stop` stops automatic retries at once (a changed host key must never be retried around).
 */
export type SshFailureReason = "host_key_changed" | "host_key_unknown" | "auth_denied" | "agent_refused" | "dns" | "refused" | "timeout"
  | "unreachable" | "closed" | "ssh_failed";
export interface SshFailure { reason: SshFailureReason; message: string; retry: boolean; stop: boolean }

export function classifySshFailure(stderr: string, terminalCommand: string): SshFailure {
  const text = stderr.replace(/\r/g, "");
  const fail = (reason: SshFailureReason, cause: string, check: string, retry: boolean, stop = false): SshFailure =>
    ({ reason, message: `${cause}\n${check}${retry ? "这类问题常是暂时的，可以稍后重试。" : "处理之前重试不会成功。"}`, retry, stop });
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|host key for .* has changed|host key for .* differs from the key for the IP address/i.test(text)) {
    return fail("host_key_changed", "服务器的 SSH 主机指纹和上次记录的不一致：可能是服务器重装或换了密钥，也可能有人在中间冒充服务器。",
      `请先通过其他可信渠道（服务器管理员、云控制台）核对新的主机指纹；确认无误后，再在终端用 ssh-keygen -R 删除旧记录并运行 ${terminalCommand} 重新确认。`, false, true);
  }
  if (/host key is known for .* you have requested strict checking|Host key verification failed/i.test(text)) {
    return fail("host_key_unknown", "本机还没有确认过这台服务器的 SSH 主机指纹。",
      `请先在终端运行 ${terminalCommand}，核对并接受主机指纹后，再在“设置 → 服务器”重新连接。`, false);
  }
  if (/sign_and_send_pubkey: signing failed|agent refused operation|incorrect passphrase|passphrase.*required/i.test(text)) {
    return fail("agent_refused", "SSH 密钥无法使用：密钥代理拒绝签名，或密钥需要口令。",
      `请解锁密钥代理（如 1Password、ssh-agent）或用 ssh-add 加载密钥，再在终端运行 ${terminalCommand} 确认能登录。`, false);
  }
  if (/Permission denied \(|Too many authentication failures|no more authentication methods|Authentication failed/i.test(text)) {
    return fail("auth_denied", "服务器拒绝了 SSH 登录：密钥不被接受。",
      `请检查用户名、本机密钥和服务器上的 ~/.ssh/authorized_keys；在终端运行 ${terminalCommand} -v 可以看到尝试了哪些密钥。`, false);
  }
  if (/Could not resolve hostname|Name or service not known|nodename nor servname|Temporary failure in name resolution|No address associated with hostname/i.test(text)) {
    return fail("dns", "无法解析服务器的主机名。",
      "请检查主机名或 ~/.ssh/config 里的别名有没有拼错，以及本机网络、DNS 或 VPN 是否正常。", true);
  }
  if (/Connection refused/i.test(text)) {
    return fail("refused", "服务器拒绝了 SSH 连接（端口上没有 sshd 在监听）。",
      "请检查端口号是否正确、服务器上的 sshd 是否在运行，以及防火墙设置；服务器重启期间也会这样。", true);
  }
  if (/timed out|Operation timed out|Connection timed out/i.test(text)) {
    return fail("timeout", "连接 SSH 服务器超时。",
      "请检查本机网络、VPN 或代理，以及服务器防火墙是否放行 SSH 端口。", true);
  }
  if (/No route to host|Network is unreachable|Host is down/i.test(text)) {
    return fail("unreachable", "本机到服务器的网络不通。",
      "请检查本机网络或 VPN 是否连上。", true);
  }
  if (/Connection closed by|Connection reset by|kex_exchange_identification|Broken pipe|Received disconnect from/i.test(text)) {
    return fail("closed", "SSH 服务器在登录前断开了连接。",
      "服务器可能同时有太多未完成的连接（sshd 的 MaxStartups），或被 fail2ban 之类的工具暂时封禁；仍失败请查看服务器的 sshd 日志。", true);
  }
  return fail("ssh_failed", "SSH 连接失败。",
    `请先在终端运行 ${terminalCommand}，确认能登录（主机密钥、密钥口令）。`, true);
}

/** Failures that retrying alone cannot fix (tunnel and ssh alike): automatic retries stop after a few attempts. */
export function isDefinitiveFailure(reason: unknown): boolean {
  return isDefinitiveTunnelFailure(reason) || reason === "host_key_unknown" || reason === "auth_denied" || reason === "agent_refused";
}
/** Failures that stop automatic retries at once. */
export function stopsRetryAtOnce(reason: unknown): boolean { return reason === "host_key_changed"; }
