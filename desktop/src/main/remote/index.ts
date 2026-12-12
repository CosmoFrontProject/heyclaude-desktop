import { windowsGitTool } from "../../../../src/client/windows.js";
import { allowedLoginUrl } from "./auth-worker";
import { readServerMemory } from "../../../../src/wire";
import { AUTH_MESSAGE, IMAGE_PREINSTALLED_ROOTS } from "../../shared/connections";
import { chooseServerVersion, newerServer } from "./server-release";
import { randomBytes } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import os from "node:os";
import { existsSync, promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";
import type { ContainerRuntime, RemoteState, SshConnection } from "../../shared/types";
import { parseHost, sshAliases, sshEnvironment, sshHostKey, terminalSshCommand } from "./ssh-config";
import { connectionIdentity } from "../session-connection";
import { authScript, bridgeCommand, configureScript, deployScript, envContent, imageScript, parseRunFile, preinstalledProbeScript, preinstalledResolveScript, preinstalledRoot, preinstalledShutdownScript, preinstalledStatusScript, preinstalledTokenScript, probeScript, pruneScript, restartDecision, restartUnresponsiveScript, serverIsolation, sha256, shutdownScript, startScript, statusScript, tokenScript, type RemoteStatus } from "./scripts";
import { validateSocketPath } from "./relay";
import { spacePaths } from "../server-space";
import { ConnectionLog, type ConnectionLogRecord } from "./connection-log";
import { classifySshFailure, classifyTunnelFailure, isDefinitiveFailure, probeTunnel, readTunnelStatus, stopsRetryAtOnce, tunnelNeedsRemoteCheck, type SshFailure } from "./ssh-failures";

export { parseHost, sshAliases } from "./ssh-config";
export { envContent, parseRunFile, preinstalledRoot, restartDecision, sha256 } from "./scripts";
export { ConnectionLog, connectionLogFile, openLogFolder } from "./connection-log";
export type RemoteAuthStatus = "unknown" | "logged-in" | "logged-out";
export interface RemoteEndpoint { getUrl(): string; token: string; identity: string }
interface Bundle { version: string; files: Record<string, { content: string; sha256: string }> }
interface Entry {
  config: SshConnection;
  log?: ConnectionLog;
  signature: string;
  hostKey: string;
  socket: string;
  url: string;
  token: string;
  remotePort?: number;
  remoteSocket?: string;
  remoteIdentity?: string;
  /** Preinstalled: the data root the server actually uses (resolveRoot); the configured one until resolved. */
  resolvedRoot?: string;
  /** When the SSH status script last answered; health checks through the tunnel fall back to it after FULL_STATUS_MS. */
  fullStatusAt?: number;
  expectedSocket?: string;
  egressIp?: string;
  memory?: RemoteState["memory"];
  relayFailures?: number;
  retryAt?: number;
  /** forward: the master's `-L` spec; bridge: a preinstalled server's local listener (no forwarding, see openBridge). */
  tunnel?: { forward: string; generation: number; bridge?: Bridge };
  timer?: NodeJS.Timeout;
  pending?: Promise<RemoteEndpoint>;
  checking?: boolean;
  login?: ChildProcessWithoutNullStreams;
  loginTimer?: NodeJS.Timeout;
  loginView?: { loginUrl?: string; needsCode?: boolean };
  stopped?: boolean;
  retired?: boolean;
  pendingUpgrade?: boolean;
  versionNotice?: string;
  runtime?: ContainerRuntime;
  version?: string;
  /** Consecutive failed health checks; drives the backoff below and stops retrying definitive tunnel failures. */
  checkFailures?: number;
  checkRetryAt?: number;
  autoRetryStopped?: boolean;
  /** Issue #22: the host key changed. Nothing retries (not even waking from sleep) until the user connects again. */
  hostKeyChanged?: boolean;
  /** Issue #72 F: each auth status check's number; a check's answer is dropped only when a later check started. */
  authSeq?: number;
  /** Issue #72 F: health checks and explicit connects take turns building the tunnel. */
  tunnelLock?: Promise<unknown>;
  /** Issue #22: a deploy left older server versions to clean up once the server has no sessions. */
  prunePending?: boolean;
  pruning?: boolean;
  logged?: string;
  /** Issue #62: since when the managed container has been running without its server answering. */
  unresponsiveSince?: number;
  /** The current error state came from the connect flow or a health check (not from a Claude login), so a later check that finds the link working may clear it. */
  linkError?: boolean;
  /** The last connect flow failed: health checks run the whole flow again (a bare tunnel may lack the token it never read). */
  flowFailed?: boolean;
  /** Why that flow failed (its sshFailure / tunnelFailure reason), for the health check's stop-retrying decisions. */
  flowCause?: unknown;
  /** Health-check full reconnects that failed in a row, and when the next one may run (FULL_RECONNECT_GAP_MS). */
  fullConnectFailures?: number;
  nextFullConnect?: number;
  /** Since when a server waiting for an upgrade has reported no sessions (UPGRADE_IDLE_MS). */
  upgradeIdleSince?: number;
}
interface Master { child?: ChildProcessWithoutNullStreams; pending?: Promise<void>; generation: number; stderr: string; stderrTotal: number }
/**
 * A preinstalled server's connection without port forwarding: a loopback listener whose every connection runs
 * bridgeCommand() over SSH and joins the local socket with that process's stdin/stdout. `last` is how the most recent
 * bridge process ended (for telling why a check through it failed).
 */
interface Bridge { server: net.Server; port: number; closed: boolean; children: Set<ChildProcessWithoutNullStreams>; last?: { code: number | null; stderr: string } }
/** master: the ControlMaster; exec: a multiplexed remote script; control: `-O check|forward|cancel` to our own master. */
export type SshCall = "master" | "exec" | "control";
interface RunOptions { op: string; input?: string; timeoutMs?: number; progress?: () => void; allowExitOne?: boolean; control?: string[]; logStderr?: boolean; quiet?: boolean }
export interface RemoteOptions {
  dataDir: string;
  bundleDir: string;
  /** Tests only: the image's two data-root defaults, newest first (IMAGE_PREINSTALLED_ROOTS); a temporary pair offline. */
  imageRoots?: readonly string[];
  onState?(state: RemoteState): void;
  hostKey?(host: string): Promise<string>;
  checkHostUse?(config: SshConnection, hostKey: string): void;
  sshBinary?: string;
  sshEnv?: NodeJS.ProcessEnv;
  pollIntervalMs?: number;
  /**
   * Health checks read /status through the tunnel and only run the SSH status script when that answer does not match
   * the server this connection verified, or after FULL_STATUS_MS. On by default on Windows, where every remote script
   * opens a new SSH login (Git's MSYS ssh cannot multiplex exec); a 5-second poll would otherwise log in 17,000 times a day.
   */
  statusViaTunnel?: boolean;
  /** Test seam for FULL_STATUS_MS. */
  fullStatusMs?: number;
  /** Test seam for UNRESPONSIVE_STOP_MS. */
  unresponsiveStopMs?: number;
  /** Test seam for UPGRADE_IDLE_MS. */
  upgradeIdleMs?: number;
  /** Tests can inject a sink. The app shares each connection's log with its live sessions. */
  log?: ConnectionLog;
  connectionLog?(id: string): ConnectionLog;
  /** Issue #15: deploy this app's server even over a newer release (dev builds with HEYCLAUDE_FORCE_SERVER_DEPLOY=1). */
  forceOwnServer?: boolean;
  /** Whether open conversations use this connection: then automatic retries never wait longer than IN_USE_RETRY_MAX_MS. */
  inUse?(connectionId: string): boolean;
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const labels: Record<RemoteState["step"], string> = { idle: "未连接", probe: "检查服务器", image: "准备容器镜像", deploy: "部署服务器", token: "读取连接凭据", start: "启动服务器", tunnel: "建立 SSH 隧道", ready: "服务器已连接", error: "连接失败", login: "Claude 登录" };
const remoteErrors: Record<string, string> = {
  relay_client_missing: "未找到可执行的 relay-client；请联系服务器管理员安装，并检查中转配置中的路径",
  relay_sudo_missing: "服务器不允许非交互 sudo；请按 docs/details.md 配置 sudoers 规则后重试",
  relay_sudo_refused: "sudo 拒绝运行 relay-client；请检查 README 中的 sudoers 规则",
  relay_ip_missing: "服务器缺少 ip 命令；请安装 iproute2 后重试",
  relay_nft_missing: "服务器缺少 nft 命令；请安装 nftables 后重试",
  relay_unreachable: "中转不可用：家庭 relay 无法连接，请检查中转服务和网络",
  relay_leftovers: "中转网络清理后仍无法启动；请检查 ~/.heyclaude/logs/relay-client.log，并按 docs/details.md 清理 heyclaude 网络",
  relay_policy_refused: "中转策略拒绝连接；请检查 relay 的设备证书、配置与访问策略",
  relay_preflight_refused: "中转网络预检查未通过；请检查服务器上的 ~/.heyclaude/logs/relay-client.log",
  relay_start_failed: "中转启动失败，见服务器上的 ~/.heyclaude/logs/relay-client.log",
  relay_stop_timeout: "等待中转网络退出超时，请检查 ~/.heyclaude/logs/relay-client.log 后重试",
  relay_requires_linux: "relay-client 中转需要 Linux 服务器",
  invalid_relay_user: "中转必须通过非 root 的 SSH 用户启动，请使用普通账户连接",
  relay_requires_podman: "中转模式的容器隔离需要 Podman；Docker 守护进程在中转网络之外，无法用于此模式",
  node_missing: "服务器未安装 Node.js；请按 https://nodejs.org/en/download 安装 Node.js 22 或更新版本，并在终端用 node -v 与 npm -v 确认后重试",
  node_old: "服务器 Node.js 版本过旧；请按 https://nodejs.org/en/download 安装 Node.js 22 或更新版本，并在终端用 node -v 与 npm -v 确认后重试",
  npm_install_failed: "运行依赖安装失败，请检查服务器能否访问 npm registry，以及 npm 是否可用",
  checksum_failed: "服务器文件校验失败，请重新连接",
  unsafe_path: "~/.heyclaude 中存在不安全的路径或符号链接，请检查后重试",
  invalid_managed_token: "受管服务器的 token 文件格式无效，请检查 ~/.heyclaude/token",
  runtime_missing: "服务器未找到 Podman 或 Docker；请自行执行 sudo apt install podman 和 sudo loginctl enable-linger $USER",
  runtime_info_failed: "无法读取容器运行时状态，请在服务器检查 podman info 或 docker info 后重试",
  foreign_container: "名为 heyclaude-server 的容器不属于 heyClaude，未作修改；请先处理同名容器后重试",
  image_pull_failed: "容器镜像准备失败，请检查服务器能否访问 docker.io 后重试",
  container_start_failed: "容器启动后服务没有应答，请在服务器检查 podman ps -a 和 podman logs --tail 100 heyclaude-server；下次连接会自动删除停止的容器并重建，仍不行可手动执行 podman rm heyclaude-server（Docker 请替换命令名）",
  container_run_failed: "容器未能创建或启动，已删除未启动的容器；请在服务器检查 podman info 和 podman ps -a heyclaude-server 后重试（Docker 请替换命令名）",
  container_no_space: "容器未能启动：服务器磁盘空间不足，已删除未启动的容器；请清理磁盘后重试",
  container_no_memory: "容器未能启动：服务器内存不足，已删除未启动的容器；请释放内存后重试",
  bundle_missing: "服务器上找不到这个版本的服务目录（可能已被另一台电脑的升级清理），请重新连接",
  container_busy: "服务器仍有会话，运行方式暂未应用；请先关闭原有会话后重试",
  container_inspect_failed: "无法读取容器状态，请在服务器检查 podman inspect heyclaude-server（Docker 请替换命令名）",
  container_port_failed: "无法读取容器的本机映射端口，请检查容器状态后重试",
  container_stop_failed: "容器未能停止，请检查容器状态后重试",
  container_remove_failed: "容器未能移除，请检查容器状态后重试",
  container_changed: "容器状态被另一个连接改变，未继续操作，请稍后重试",
  other_mode_running: "另一种运行方式的服务器仍在运行，未启动重复服务；请关闭原有会话后重试",
  start_lock_busy: "另一个连接正在启动服务器，请稍后重试",
  config_changed: "服务器配置已被另一个连接改变，未启动服务；请重新连接",
  preinstalled_root_missing: "服务器上没有 HeyClaude 的数据目录：预装服务没有装好或还没有运行（由平台管理），等待平台重启；请核对设置里的数据目录",
  preinstalled_token_missing: "服务器上没有 HeyClaude 的连接令牌：预装服务没有装好或还没有运行（由平台管理），等待平台重启",
  preinstalled_cli_missing: "预装服务器的镜像里没有 Claude CLI（镜像自带服务端里的 SDK 原生包）；请让平台按 deploy/preinstalled 重新构建镜像",
};
/** A preinstalled server that does not answer: the platform restarts it; this app never tries to. */
export const PREINSTALLED_DOWN_MESSAGE = "服务器上的 HeyClaude 没有运行（由平台管理），等待平台重启";
const preinstalledDown = (message = PREINSTALLED_DOWN_MESSAGE) => Object.assign(new Error(message), { preinstalledDown: true });
/**
 * How long the image's launcher may take to start the server again after /shutdown: 1 s after a clean exit, and a new
 * package that keeps exiting quickly falls back to the image's after three tries (about 8 s of backoff plus the starts).
 */
export const PREINSTALLED_RESTART_WAIT_MS = 45_000;
/** The image's node is too old (or missing): only a new image fixes that. Server versions are upgraded by this app. */
export const PREINSTALLED_NODE_MESSAGE = "预装服务器镜像里的 Node.js 过旧或没有（需要 22 或更新版本）；请按 deploy/preinstalled 重新构建并换上镜像";
/** Remote error codes in an automatic upgrade of a preinstalled server, worded for its data root. */
const preinstalledErrors: Record<string, string> = {
  unsafe_path: "数据目录的 server/ 下有不安全的路径或符号链接",
  npm_install_failed: "服务器上 npm ci 失败（请确认容器能访问 npm registry、磁盘和内存够用）",
  checksum_failed: "服务器上的文件校验失败",
  preinstalled_root_missing: "服务器上没有数据目录",
  bundle_too_large: "服务包过大",
};
export type PreinstalledUpgrade = "none" | "newer" | "deploy" | "busy" | "rejected" | "no_npm";
/**
 * Whether to deploy this app's bundle to a preinstalled server running `running`: the managed rules
 * (chooseServerVersion: same version or a newer release on the server, nothing to do; forceOwn always deploys), except
 * that a version the image's launcher already refused is not deployed again, the image needs npm, and a server with
 * sessions waits until they end.
 */
export function preinstalledUpgrade(running: { version: string; sessions: number }, ours: string,
  probe: { npm?: unknown; launcher?: { rejected?: { current?: unknown } | null } | null }, forceOwn = false): PreinstalledUpgrade {
  const target = chooseServerVersion(ours, running.version, "none", forceOwn);
  if (!target.deploy) return running.version === ours ? "none" : "newer";
  if (probe.launcher?.rejected?.current === ours) return "rejected";
  if (probe.npm !== true) return "no_npm";
  return running.sessions > 0 ? "busy" : "deploy";
}
function preinstalledNotice(decision: PreinstalledUpgrade, running: { version: string; sessions: number }, ours: string, root: string): string | undefined {
  switch (decision) {
    case "newer": return `服务器上是更新的发布（${running.version}），沿用它，不换回本机附带的 ${ours}`;
    case "busy": return `仍在使用 ${running.version}（有 ${running.sessions} 个会话）；会话结束后自动升级到 ${ours}`;
    case "rejected": return `本机附带的 ${ours} 已装到服务器的数据目录，但镜像里的启动器没有采用它（校验不过或连续启动失败），仍在使用 ${running.version}；详见服务器上 ${root}/logs/server.log`;
    case "no_npm": return `服务器上的 HeyClaude（${running.version}）比本机附带的（${ours}）旧，但镜像里没有 npm，无法自动升级；请按 deploy/preinstalled 重新构建并换上镜像`;
    default: return undefined;
  }
}

export function relayRetryDelay(failures: number): number {
  return [30_000, 60_000, 120_000, 300_000][Math.min(Math.max(0, failures - 1), 3)];
}
/**
 * Health-check backoff after consecutive failures: 5 s, 15 s, 30 s, 1 min, 2 min, then every 5 min (at the default 5 s
 * poll). While conversations use the connection, at most every IN_USE_RETRY_MAX_MS: a network that comes back after a
 * few minutes is noticed within seconds, before the server gives up on them, instead of after a long wait.
 */
export const IN_USE_RETRY_MAX_MS = 15_000;
export function checkRetryDelay(failures: number, pollMs = 5000, inUse = false): number {
  const delay = pollMs * [1, 3, 6, 12, 24, 60][Math.min(Math.max(0, failures - 1), 5)];
  return inUse ? Math.min(delay, Math.max(pollMs, IN_USE_RETRY_MAX_MS)) : delay;
}
export const DEFINITIVE_TUNNEL_RETRIES = 3;
/**
 * A failed connect flow is retried by health checks as a whole flow, at least this far apart (on top of checkRetryDelay):
 * each one is several SSH logins, and a burst of them makes jump hosts refuse connections.
 */
export const FULL_RECONNECT_GAP_MS = [10_000, 20_000, 30_000, 60_000];
/**
 * A server waiting for an upgrade is upgraded once it has reported no sessions for this long. Sessions resuming after a
 * restart make the count flap between 0 and 1, and upgrading on the first 0 broke those resumes over and over.
 */
export const UPGRADE_IDLE_MS = 20_000;
/** With statusViaTunnel, the SSH status script still runs at least this often. */
export const FULL_STATUS_MS = 5 * 60_000;
/**
 * Issue #62: a managed container that runs without its server answering for this long stops the automatic retries
 * (each one is a full connect, and on Windows dozens of SSH logins); the user can restart the service instead.
 */
export const UNRESPONSIVE_STOP_MS = 3 * 60_000;
/** Issue #62: shown when the managed container runs but its server does not answer. */
export const SERVICE_UNRESPONSIVE_MESSAGE = "服务无应答：服务器上的受管容器在运行，但里面的服务没有回应。可以稍后再试，或在“设置 → 服务器”点“重启服务”（会结束这台服务器上的会话）";

/**
 * The user's ssh_config still resolves the host, user, port, keys and proxies, but it must not add channels:
 * agent/X11 forwarding would hand local credentials to a semi-trusted server, RemoteCommand breaks every exec,
 * and LocalForward/RemoteForward would open listeners. ClearAllForwardings would also drop our own `-L` on
 * `-O forward|cancel`, so control requests skip the config file instead (they only talk to our master socket).
 */
export function sshArgs(hostValue: string, socket: string, tail: string[], call: SshCall): string[] {
  const host = parseHost(hostValue);
  return [...(call === "control" ? ["-F", "/dev/null"] : []),
    "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2",
    "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "-o", "RemoteCommand=none", "-o", "RequestTTY=no",
    ...(call === "control" ? [] : ["-o", "ClearAllForwardings=yes"]),
    "-o", `ControlMaster=${call === "master" ? "yes" : "no"}`, "-o", "ControlPersist=no", "-o", "ForkAfterAuthentication=no", "-S", socket,
    ...(host.port ? ["-p", String(host.port)] : []), ...tail, "--", host.destination];
}

export function socketForward(localPort: number, socket: string): string {
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) throw new Error("本地端口无效");
  return `127.0.0.1:${localPort}:${validateSocketPath(socket)}`;
}
function operationError(code: string): Error {
  return Object.assign(new Error(remoteErrors[code] ?? "服务器操作失败，请检查受管目录和运行环境"), { remoteCode: code });
}
/** Issue #22: an error that says why ssh failed; `sshFailure` / `retryStop` drive the health-check retries. */
function sshError(failure: SshFailure): Error {
  return Object.assign(new Error(failure.message), { sshFailure: failure.reason, retryStop: failure.stop });
}
function outputError(output: string): string | undefined {
  return output.split("\n").flatMap((line) => { try { const value = JSON.parse(line); return typeof value?.error === "string" ? [value.error] : []; } catch { return []; } }).at(-1);
}

export async function loadBundle(dir: string): Promise<Bundle> {
  const manifest = JSON.parse(await fs.readFile(path.join(dir, "manifest.json"), "utf8"));
  if (typeof manifest.version !== "string" || !/^[A-Za-z0-9][\w.+-]{0,127}$/.test(manifest.version)) throw new Error("服务器资源包版本无效，请重新构建应用");
  const files: Bundle["files"] = {};
  for (const name of ["server.mjs", "package.json", "package-lock.json"]) {
    const bytes = await fs.readFile(path.join(dir, name));
    const hash = sha256(bytes);
    if (manifest.files?.[name] !== hash) throw new Error("服务器资源包校验失败，请重新构建应用");
    files[name] = { content: bytes.toString("base64"), sha256: hash };
  }
  return { version: manifest.version, files };
}

/**
 * Issue #72 F: the version `current` names, unless that directory is broken (files or dependencies missing, or, for
 * this app's own version, files that differ from the bundle) and no server runs from it. A broken one counts as not
 * installed, so this app deploys (deployScript moves the broken directory aside and installs again).
 */
export function usableInstall(probe: { installedVersion?: string | null; installed?: { intact?: boolean; hashes?: Record<string, string> | null; running?: boolean } | null },
  bundle: Pick<Bundle, "version" | "files">, isolation: string | undefined): string | null {
  const dir = probe.installedVersion ?? null, state = probe.installed;
  if (!dir || !state || state.running) return dir;
  if (state.intact !== true) return null;
  if (dir === bundle.version + (isolation === "container" ? "-c" : "")) {
    for (const [name, file] of Object.entries(bundle.files)) if (state.hashes?.[name] !== file.sha256) return null;
  }
  return dir;
}

const loginFailures: Record<string, string> = {
  cli_exit: "Claude 登录未完成，请检查服务器网络后重新登录",
  no_token: "服务器未取得 Claude 登录凭据，请重新登录",
  timeout: "Claude 登录超时，请重新登录",
  write_failed: "服务器无法保存 Claude 登录凭据，请检查登录目录权限",
  invalid_code: "授权码无效，请重新登录",
  rejected: "授权码没有被接受（可能不完整、已过期或已用过），请重新登录",
  relay_unsupported: "中转出口不支持 Claude 登录，请使用服务器直连",
};

export class RemoteManager {
  private entries = new Map<string, Entry>();
  private states = new Map<string, RemoteState>();
  private allEntries = new Set<Entry>();
  private hostLocks = new Map<string, Promise<unknown>>();
  private disposed = false;
  private processes = new Set<ChildProcessWithoutNullStreams>();
  private masters = new Map<string, Master>();
  /** Open bridge listeners of preinstalled connections, closed on dispose. */
  private bridges = new Set<Bridge>();
  private instance = randomBytes(12).toString("hex");
  /**
   * Issue #72 F: the server bundle this app deploys, read once. A dev build used to re-read out/server on every connect
   * flow, deploying whatever a build in the same checkout had just written; now it deploys what it started with.
   */
  private bundle?: Promise<Bundle>;
  constructor(private options: RemoteOptions) {}
  private ownBundle(): Promise<Bundle> {
    this.bundle ??= loadBundle(this.options.bundleDir).catch((error) => { this.bundle = undefined; throw error; });
    return this.bundle;
  }
  private record(entry: Entry, record: ConnectionLogRecord) {
    const log = entry.log ??= this.options.connectionLog?.(entry.config.id) ?? this.options.log ?? new ConnectionLog(spacePaths(this.options.dataDir, entry.config.id).log);
    log.write("ssh", { connection: entry.config.id, host: entry.config.host, ...record });
  }

  knownVersion(config: SshConnection): string | undefined {
    const entry = this.entries.get(config.id);
    if (entry && !entry.retired && entry.config.host === config.host) return entry.version;
  }
  /** stop: the connection was deleted or its host changed (no sessions left on it); see retire(). */
  forgetProfile(id: string, stop = true) {
    const entry = this.entries.get(id);
    if (entry) {
      if (stop) this.retire(entry);
      else { entry.retired = true; this.cancelLogin(entry); }
      this.entries.delete(id);
    }
    this.states.delete(id);
    this.options.onState?.(this.getState(id));
  }
  /**
   * Issue #72 F: a deleted connection, or one whose host changed, stops polling and gives up its forward at once
   * instead of keeping both until the app quits. (Settings refuse those changes while sessions use it: applySettings.)
   */
  private retire(entry: Entry) {
    entry.retired = true; entry.stopped = true;
    clearInterval(entry.timer); entry.timer = undefined;
    this.cancelLogin(entry);
    if (entry.tunnel) void this.closeTunnel(entry).catch(() => {});
  }
  aliases() { return sshAliases(); }
  getState(id: string): RemoteState { return this.states.get(id) ?? { connectionId: id, step: "idle", message: "未连接" }; }
  private state(entry: Entry, step: RemoteState["step"], message = labels[step], extra: Partial<RemoteState> = {}) {
    if (entry.retired) return;
    // Callers that report a connection failure set it again right after this call.
    entry.linkError = false;
    const state: RemoteState = { connectionId: entry.config.id, step, message, isolation: entry.config.isolation,
      runtime: entry.runtime, egress: entry.config.egress ?? "direct", egressIp: entry.egressIp, memory: step === "ready" ? entry.memory : undefined, ...entry.loginView, ...extra };
    this.states.set(entry.config.id, state); this.options.onState?.(state);
    // Step changes and every distinct outcome; progress counters within a step are not worth a line each.
    const logged = step === "error" || step === "ready" ? `${step}\n${message}` : step;
    if (logged !== entry.logged) { entry.logged = logged; this.record(entry, { event: "state", step, message }); }
  }
  /** direct: an exec that does not use the ControlMaster (its own SSH login), for when the master refuses another session. */
  private spawn(entry: Entry, tail: string[], call: SshCall, command?: string, direct = false): ChildProcessWithoutNullStreams {
    const windows = process.platform === "win32";
    // MSYS supports the master's control requests. A multiplexed exec also needs Unix FD passing.
    const controlPath = direct && call === "exec" ? "none" : windows ? (call === "exec" ? "none" : path.basename(entry.socket)) : entry.socket;
    const args = sshArgs(entry.config.host, controlPath, tail, call);
    // Git's MSYS account home can differ from the Windows profile. Use the same config
    // as the host picker. Control operations must keep their empty config.
    if (windows && call !== "control") {
      const config = path.join(os.homedir(), ".ssh", "config");
      if (existsSync(config)) args.unshift("-F", config.split(path.sep).join("/"));
    }
    // Keep the large managed scripts off the Windows command line. The remaining stdin is the
    // original deployment payload or interactive login stream, byte for byte.
    if (command) args.push(windows ? 'IFS= read -r hc && exec sh -c "$(printf %s "$hc" | base64 -d)"' : command);
    if (this.disposed) throw new Error("连接管理器已关闭");
    const binary = this.options.sshBinary ?? (windows ? windowsGitTool("ssh") : "ssh");
    const child = spawn(binary, args, { env: sshEnvironment(this.options.sshEnv ?? process.env), stdio: "pipe",
      ...(windows ? { cwd: path.dirname(entry.socket), windowsHide: true } : {}) });
    if (windows && command) {
      child.stdin.on("error", () => {});
      child.stdin.write(Buffer.from(command, "utf8").toString("base64") + "\n");
    }
    this.processes.add(child); child.once("close", () => this.processes.delete(child));
    return child;
  }
  private async run(entry: Entry, command: string | undefined, options: RunOptions): Promise<string> {
    const { input, timeoutMs = 30_000, progress, allowExitOne = false, control } = options;
    if (!control) await this.ensureMaster(entry);
    const child = this.spawn(entry, control ?? [], control ? "control" : "exec", command);
    const started = Date.now();
    return new Promise((resolve, reject) => {
      let out = "", err = "", settled = false;
      const finish = (error?: Error, code?: number | null) => {
        if (settled) return; settled = true; clearTimeout(timer);
        // Never log stdout (tokens) or stdin (bundles, env, auth codes); health-check noise is skipped when quiet and successful.
        const stderr = options.logStderr === false ? undefined : err.trim() || undefined;
        if (!options.quiet && (error || code !== 0 || stderr || !["status", "-O check"].includes(options.op))) {
          this.record(entry, { event: "ssh", op: options.op, code: code ?? null, ms: Date.now() - started, ...(error && code === undefined ? { result: error.message } : {}), stderr });
        }
        if (error) { child.kill(); reject(error); } else resolve(out);
      };
      const timer = setTimeout(() => finish(new Error("SSH 操作超时，请检查网络后重试")), timeoutMs);
      child.stdout.on("data", (chunk) => { out += chunk.toString(); progress?.(); if (out.length > 2 * 1024 * 1024) finish(new Error("服务器返回内容过多")); });
      child.stderr.on("data", (chunk) => { err = (err + chunk.toString()).slice(-8192); progress?.(); });
      child.stdin.on("error", () => {});
      child.on("error", () => finish(new Error("无法启动 SSH，请确认系统已安装 ssh")));
      child.on("close", (code) => {
        if (code === 0 || (allowExitOne && code === 1)) return finish(undefined, code);
        const codeMessage = outputError(out);
        if (codeMessage) return finish(operationError(codeMessage), code);
        // ssh exits 255 for its own failures (issue #22: classified by stderr); other codes are the remote command's.
        if (code === 255) {
          const failure = classifySshFailure(err, terminalSshCommand(entry.config.host));
          this.record(entry, { event: "ssh_failure", op: options.op, reason: failure.reason, retry: failure.retry });
          return finish(sshError(failure), code);
        }
        finish(new Error("SSH 远程操作失败，请检查服务器运行环境"), code);
      });
      child.stdin.end(input);
    });
  }
  private async json(entry: Entry, op: string, script: string, input?: string, timeoutMs = 30_000): Promise<any> {
    const text = await this.run(entry, script, { op, input, timeoutMs });
    try { const result = JSON.parse(text); if (result?.error) throw operationError(result.error); return result; }
    catch (error) { if (error instanceof SyntaxError) throw new Error("服务器返回格式无效，请检查 SSH 启动脚本是否输出额外文字"); throw error; }
  }

  async connect(config: SshConnection, resolvedHost?: string): Promise<RemoteEndpoint> {
    if (this.disposed) throw new Error("连接管理器已关闭");
    config = { ...config, isolation: config.isolation ?? "container", egress: config.egress ?? "direct" };
    // A preinstalled server has no relay egress (the platform owns its network) and a validated data root.
    if (config.isolation === "preinstalled") config = { ...config, egress: "direct", preinstalledRoot: preinstalledRoot(config) };
    parseHost(config.host);
    if (!/^[\w-]{1,100}$/.test(config.id)) throw new Error("连接编号无效");
    const dir = path.join(this.options.dataDir, "ssh");
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if ((await fs.lstat(dir)).isSymbolicLink()) throw new Error("SSH 控制目录不能是符号链接");
    await fs.chmod(dir, 0o700);
    const host = parseHost(config.host);
    const hostKey = resolvedHost ?? await this.options.hostKey?.(config.host) ?? sshHostKey(config.host);
    const socket = path.join(dir, sha256(JSON.stringify([this.instance, host.destination, host.port, hostKey])).slice(0, 12));
    if (process.platform !== "win32" && Buffer.byteLength(socket) > 86) throw new Error("应用数据目录路径过长，无法创建 SSH 控制连接");
    this.options.checkHostUse?.(config, hostKey);
    const signature = JSON.stringify([config.host, hostKey, envContent(config)]);
    let entry = this.entries.get(config.id);
    if (entry?.pending) {
      if (entry.signature === signature) return entry.pending;
      await entry.pending.catch(() => {});
      return this.connect(config, resolvedHost);
    }
    if (entry && entry.signature !== signature) {
      if (entry.login) { this.cancelLogin(entry); this.state(entry, "ready", "旧连接的 Claude 登录已取消"); }
      // The old forward stays: sessions may still use it while the new target is refused (busy). Settings forget it.
      entry.retired = true;
    }
    if (!entry || entry.signature !== signature) { entry = { config: { ...config }, signature, hostKey, socket, url: "", token: "" }; this.entries.set(config.id, entry); this.allEntries.add(entry); }
    entry.config = { ...config };
    return this.startConnect(entry, true);
  }
  /** The endpoint of a server that is connected right now, for side requests such as the / menu's command list. */
  readyEndpoint(id: string): RemoteEndpoint | undefined {
    const entry = this.entries.get(id);
    return entry && !entry.stopped && entry.url && this.getState(id).step === "ready" ? this.endpoint(entry) : undefined;
  }
  private endpoint(entry: Entry): RemoteEndpoint {
    return { getUrl: () => entry.url, token: entry.token, identity: connectionIdentity(entry.config) };
  }
  private startConnect(entry: Entry, explicit = false): Promise<RemoteEndpoint> {
    const previous = this.hostLocks.get(entry.hostKey) ?? Promise.resolve();
    const flow = previous.catch(() => {}).then(() => {
      if (explicit) {
        this.options.checkHostUse?.(entry.config, entry.hostKey);
        // A different alias may be retiring this forward. Reuse it only after the host lock is ours.
        if (!entry.stopped && entry.url && (!entry.pendingUpgrade || entry.login) && this.getState(entry.config.id).step !== "error") return this.endpoint(entry);
        entry.stopped = false; entry.retryAt = undefined;
        entry.checkFailures = 0; entry.checkRetryAt = undefined; entry.autoRetryStopped = false; entry.hostKeyChanged = false;
        entry.fullConnectFailures = 0; entry.nextFullConnect = undefined;
      }
      return this.connectFlow(entry);
    });
    this.hostLocks.set(entry.hostKey, flow);
    const promise = flow.finally(() => { if (entry.pending === promise) entry.pending = undefined; });
    entry.pending = promise; return promise;
  }
  private async connectFlow(entry: Entry): Promise<RemoteEndpoint> {
    let step: RemoteState["step"] = "probe";
    let startingRelay = false;
    try {
      this.options.checkHostUse?.(entry.config, entry.hostKey);
      if (entry.config.isolation === "preinstalled") return await this.preinstalledFlow(entry, (next) => { step = next; });
      this.state(entry, step);
      const probe = await this.json(entry, "probe", probeScript(entry.config));
      entry.expectedSocket = validateSocketPath(probe.socketPath);
      entry.runtime = probe.runtime;
      if (Number(String(probe.node).split(".")[0]) < 22) throw new Error(`Node.js ${String(probe.node)} 版本过旧；请先在服务器安装 Node.js 22 或更新版本`);
      if (!["linux", "darwin"].includes(probe.platform) || !["x64", "arm64"].includes(probe.arch)) throw new Error("服务器需要 Linux 或 macOS（x64 / arm64）");
      const bundle = await this.ownBundle();
      const isolation = entry.config.isolation;
      if (entry.config.egress === "relay" && isolation === "container" && probe.runtime?.name !== "podman") throw new Error(remoteErrors.relay_requires_podman);
      if (isolation === "container") {
        if (!probe.runtime && probe.runtimeError) throw new Error(remoteErrors[probe.runtimeError] ?? remoteErrors.runtime_info_failed);
        if (!probe.runtime) throw new Error(remoteErrors.runtime_missing);
        step = "image"; this.state(entry, step);
        let last = 0, ticks = 0;
        await this.run(entry, imageScript(), { op: "image", timeoutMs: 10 * 60_000, progress: () => {
          ticks++; if (Date.now() - last > 800) { last = Date.now(); this.state(entry, "image", `准备容器镜像 · 已收到 ${ticks} 次进度`); }
        } });
      }
      // Issue #15 item 6: a newer release already installed for this run mode is used as it is, never replaced.
      const target = chooseServerVersion(bundle.version, usableInstall(probe, bundle, isolation), isolation, this.options.forceOwnServer);
      if (target.deploy) {
        step = "deploy"; this.state(entry, step, `部署 ${bundle.version} · ${probe.platform}/${probe.arch}`);
        let last = 0, ticks = 0;
        await this.run(entry, deployScript(isolation), { op: "deploy", input: JSON.stringify(bundle), timeoutMs: 10 * 60_000, progress: () => {
          ticks++; if (Date.now() - last > 800) { last = Date.now(); this.state(entry, "deploy", `安装运行依赖 · 已收到 ${ticks} 次进度`); }
        } });
        entry.prunePending = true;
      }
      step = "token"; this.state(entry, step);
      const tokenResult = await this.json(entry, "token", tokenScript());
      if (typeof tokenResult.token !== "string" || !/^[a-f0-9]{64}$/.test(tokenResult.token)) throw new Error("受管服务器凭据无效");
      entry.token = tokenResult.token;
      step = "start"; this.state(entry, step);
      const env = envContent(entry.config), hash = sha256(env);
      let running = await this.remoteStatus(entry);
      const decision = restartDecision(running, target.version, hash, this.options.forceOwnServer);
      let notice: string | undefined;
      entry.pendingUpgrade = decision === "busy";
      if (decision === "busy") {
        if ((running?.isolation ?? "none") !== isolation) throw new Error(remoteErrors.container_busy);
        if ((running?.egress ?? "direct") !== entry.config.egress) throw new Error("服务器仍有会话，出口设置暂未应用；请先关闭原有会话后重试");
        if (running?.authMode !== entry.config.authMode || running?.configHash !== hash) throw new Error("服务器仍有会话，认证或网关设置暂未应用；请先关闭原有会话后重试");
        notice = `仍在使用 ${running.version}（有 ${running.sessions} 个会话）；会话结束后自动升级`;
      } else {
        this.options.checkHostUse?.(entry.config, entry.hostKey);
        await this.json(entry, "configure", configureScript(), JSON.stringify({ env, hash }));
        if (decision === "restart") {
          // The socket pathname is stable across restarts. Retire old forwards before changing
          // modes, so another profile cannot accidentally reconnect through the new egress.
          for (const other of this.allEntries) if (other !== entry && other.hostKey === entry.hostKey && envContent(other.config) !== env) {
            await this.closeTunnel(other);
            other.stopped = true;
            this.state(other, "error", "服务器配置已由另一个连接更改，请重新连接");
          }
          const result = await this.json(entry, "shutdown", shutdownScript(running?.isolation ?? "none"), undefined, 60_000);
          if (!result) throw new Error("服务器刚开始了新会话，未重启；请关闭会话后重试");
          for (let i = 0; i < 60 && await this.remoteStatus(entry); i++) await sleep(100);
          if (await this.remoteStatus(entry)) throw new Error("等待旧服务器退出超时，请稍后重试");
          running = undefined;
        }
        if (decision !== "keep") {
          startingRelay = entry.config.egress === "relay";
          const started = await this.json(entry, "start", startScript(target.version, isolation, hash, entry.config), undefined, entry.config.egress === "relay" ? 100_000 : 30_000);
          // Issue #62: a container that was already running and did not answer gets a few more tries, not a start's 80.
          const stuck = isolation === "container" && started?.started === false && started?.running === true;
          for (let i = 0; i < (stuck ? 3 : 80); i++) { running = await this.remoteStatus(entry); if (running) break; await sleep(100); }
          if (!running && stuck) throw Object.assign(new Error(SERVICE_UNRESPONSIVE_MESSAGE), { serviceUnresponsive: true });
          if (!running) throw new Error(isolation === "container" ? remoteErrors.container_start_failed : "服务器未能启动，请检查 ~/.heyclaude/logs/server.log");
          if ((running.isolation ?? "none") !== isolation || (running.egress ?? "direct") !== entry.config.egress || restartDecision(running, target.version, hash, this.options.forceOwnServer) !== "keep") {
            throw new Error("另一个连接正在使用不同的服务器配置；请关闭原有会话后重试");
          }
        }
      }
      if (!running) throw new Error("服务器状态不可用");
      if (!notice && running.version !== bundle.version && newerServer(running.version, bundle.version)) notice = `服务器上是更新的发布（${running.version}），沿用它，不换回本机附带的 ${bundle.version}`;
      entry.version = running.version;
      entry.egressIp = typeof running.egressIp === "string" && net.isIP(running.egressIp) ? running.egressIp : undefined;
      if (running.runtime && probe.activeRuntime?.name === running.runtime) entry.runtime = probe.activeRuntime;
      step = "tunnel"; this.state(entry, step);
      await this.tunnel(entry, running);
      entry.relayFailures = 0; entry.retryAt = undefined;
      entry.versionNotice = notice;
      this.state(entry, "ready", notice ?? (entry.config.egress === "relay" && !entry.egressIp ? "服务器已连接；警告：未能测得出口 IP" : "服务器已连接"));
      this.startHealthCheck(entry);
      if (entry.prunePending && running.sessions === 0) this.schedulePrune(entry);
      return this.endpoint(entry);
    } catch (error) {
      const unresponsive = (error as { serviceUnresponsive?: boolean }).serviceUnresponsive === true;
      const down = (error as { preinstalledDown?: boolean }).preinstalledDown === true;
      const message = unresponsive || down ? (error as Error).message : `${labels[step]}失败：${(error as Error).message}`;
      // A preinstalled server the platform has not (re)started yet: keep checking with the usual backoff, never start it.
      if (down) this.startHealthCheck(entry);
      if (down) { this.state(entry, "error", message); entry.linkError = true; throw Object.assign(new Error(message), { preinstalledDown: true }); }
      if (startingRelay) {
        entry.relayFailures = (entry.relayFailures ?? 0) + 1;
        entry.retryAt = Date.now() + relayRetryDelay(entry.relayFailures);
        this.startHealthCheck(entry);
      }
      if (unresponsive) {
        entry.unresponsiveSince ??= Date.now();
        this.startHealthCheck(entry); // keeps watching: a server that answers again is picked up without a click
      }
      this.state(entry, "error", message, unresponsive ? { serviceUnresponsive: true } : {});
      entry.linkError = true;
      // Any other failure (a refused jump host, a timeout) used to leave nothing retrying: health checks only started
      // after a successful connect, so a connection that failed at startup stayed down until the user reconnected.
      // (A relay or an unresponsive server already has its own retrying above.)
      if (!startingRelay && !unresponsive && !entry.stopped && !entry.retired && !this.disposed) {
        entry.flowFailed = true;
        entry.flowCause = (error as { tunnelFailure?: unknown }).tunnelFailure ?? (error as { sshFailure?: unknown }).sshFailure;
        this.startHealthCheck(entry);
      }
      throw Object.assign(new Error(message), unresponsive ? { serviceUnresponsive: true } : {});
    }
  }
  /** The data root in use for a preinstalled connection: resolved, or the configured one until it is. */
  private rootOf(entry: Entry): string { return entry.resolvedRoot ?? preinstalledRoot(entry.config); }
  private async ensureRoot(entry: Entry): Promise<string> { return entry.resolvedRoot ?? this.resolveRoot(entry); }
  /**
   * 2026-11-24: the image moved its data root from /srv/slot/data/heyclaude to /srv/slot/data/cruntime (its launcher renames
   * the old directory on the first start). A connection set to either image default follows the data: the root with a live
   * socket, else the one that exists, newest first. A data root set by hand is used as it is. Asked again on every connect.
   */
  private async resolveRoot(entry: Entry): Promise<string> {
    const configured = preinstalledRoot(entry.config), roots = this.options.imageRoots ?? IMAGE_PREINSTALLED_ROOTS;
    if (!roots.includes(configured)) return entry.resolvedRoot = configured;
    const found = (await this.run(entry, preinstalledResolveScript(roots), { op: "resolve-root", timeoutMs: 30_000 })).trim();
    entry.resolvedRoot = roots.includes(found) ? found : configured;
    if (entry.resolvedRoot !== configured) this.record(entry, { event: "resolve-root", root: entry.resolvedRoot });
    return entry.resolvedRoot;
  }
  /** The connection settings for a CLI script on a preinstalled server, with the data root it actually uses. */
  private async authConfig(entry: Entry): Promise<SshConnection> {
    return entry.config.isolation === "preinstalled" ? { ...entry.config, preinstalledRoot: await this.ensureRoot(entry) } : entry.config;
  }
  /**
   * A preinstalled server (docs/preinstalled-server.md): the platform builds, starts, restarts and replaces the container;
   * the image's launcher runs the HeyClaude service in it. This probes (no container runtime), reads the token the
   * launcher made, and checks the running server. When the server is older than this app's bundle (chooseServerVersion's
   * rules: a newer release on the server is kept) and idle, it deploys the bundle into `<root>/server/` with the image's
   * node and npm (deployScript, the direct-run install), so the launcher prefers it at its next start. A changed
   * configuration is written to server.env. Either way an idle server is asked to exit (/shutdown) and the launcher starts
   * it again; with sessions the upgrade waits until they end. Then it connects through the SSH bridge. It never starts or
   * stops the service itself, never touches the image's own server package, and never runs a container command; a server that does
   * not answer is waited for with the health check's backoff.
   */
  private async preinstalledFlow(entry: Entry, setStep: (step: RemoteState["step"]) => void): Promise<RemoteEndpoint> {
    setStep("probe"); this.state(entry, "probe", "检查预装服务器");
    const root = await this.resolveRoot(entry);
    let probe: any;
    try { probe = await this.json(entry, "probe", preinstalledProbeScript(root)); }
    catch (error) {
      const code = (error as { remoteCode?: string }).remoteCode;
      if (code === "node_missing" || code === "node_old") throw new Error(PREINSTALLED_NODE_MESSAGE);
      throw error;
    }
    if (Number(String(probe.node).split(".")[0]) < 22) throw new Error(`${PREINSTALLED_NODE_MESSAGE}（服务器上是 ${String(probe.node)}）`);
    if (!["linux", "darwin"].includes(probe.platform) || !["x64", "arm64"].includes(probe.arch)) throw new Error("服务器需要 Linux 或 macOS（x64 / arm64）");
    entry.expectedSocket = validateSocketPath(probe.socketPath);
    entry.runtime = undefined;
    if (probe.root !== true) throw preinstalledDown(`${remoteErrors.preinstalled_root_missing}（${root}）`);
    const env = envContent(entry.config), hash = sha256(env);
    entry.pendingUpgrade = false;
    let notice: string | undefined, deployed: string | undefined;
    const bundle = await this.ownBundle().catch(() => undefined);
    const seen = parseRunFile(probe.running) && Number.isInteger(probe.running?.sessions) && probe.running.sessions >= 0 ? probe.running as RemoteStatus : undefined;
    if (bundle && seen) {
      const decision = preinstalledUpgrade(seen, bundle.version, probe, this.options.forceOwnServer);
      notice = preinstalledNotice(decision, seen, bundle.version, root);
      if (decision === "busy") entry.pendingUpgrade = true;
      if (decision === "deploy") {
        setStep("deploy"); this.state(entry, "deploy", `部署 ${bundle.version} 到数据目录 · ${probe.platform}/${probe.arch}`);
        let last = 0, ticks = 0;
        try {
          await this.run(entry, deployScript("none", root), { op: "deploy", input: JSON.stringify(bundle), timeoutMs: 10 * 60_000, progress: () => {
            ticks++; if (Date.now() - last > 800) { last = Date.now(); this.state(entry, "deploy", `安装运行依赖 · 已收到 ${ticks} 次进度`); }
          } });
          deployed = bundle.version; entry.prunePending = true;
          this.record(entry, { event: "upgrade", result: "deployed", version: bundle.version, from: seen.version });
        } catch (error) {
          if (this.disposed || entry.stopped) throw error;
          // The running server keeps working: say why it was not upgraded, and try again at the next explicit connect.
          const code = (error as { remoteCode?: string }).remoteCode;
          const reason = code && preinstalledErrors[code] ? preinstalledErrors[code] : (error as Error).message;
          this.record(entry, { event: "upgrade", result: "failed", reason: code ?? "error" });
          notice = `自动升级失败：${reason}；仍在使用 ${seen.version}`;
        }
      }
    }
    setStep("token"); this.state(entry, "token");
    let tokenResult: { token?: unknown };
    try { tokenResult = await this.json(entry, "token", preinstalledTokenScript(root)); }
    catch (error) {
      const code = (error as { remoteCode?: string }).remoteCode;
      if (code === "preinstalled_token_missing" || code === "preinstalled_root_missing") throw preinstalledDown((error as Error).message);
      throw error;
    }
    if (typeof tokenResult.token !== "string" || !/^[a-f0-9]{64}$/.test(tokenResult.token)) throw new Error("受管服务器凭据无效");
    entry.token = tokenResult.token;
    setStep("start"); this.state(entry, "start", "检查服务器上的 HeyClaude");
    let running = await this.remoteStatus(entry);
    if (!running) throw preinstalledDown();
    const reconfigure = running.configHash !== hash || running.authMode !== entry.config.authMode || (running.egress ?? "direct") !== "direct";
    if (reconfigure && running.sessions > 0) throw new Error("服务器仍有会话，认证或网关设置暂未应用；请先关闭原有会话后重试");
    // A version this flow just deployed that the server does not run yet (the launcher only switches when it starts the server).
    const upgrade = deployed !== undefined && running.version !== deployed ? deployed : undefined;
    if (upgrade && running.sessions > 0) {
      entry.pendingUpgrade = true;
      notice = preinstalledNotice("busy", running, upgrade, root);
    }
    if (reconfigure || (upgrade && running.sessions === 0)) {
      this.options.checkHostUse?.(entry.config, entry.hostKey);
      if (reconfigure) {
        // Same as a managed restart: other profiles of this host with another configuration lose their connection first.
        for (const other of this.allEntries) if (other !== entry && other.hostKey === entry.hostKey && envContent(other.config) !== env) {
          await this.closeTunnel(other);
          other.stopped = true;
          this.state(other, "error", "服务器配置已由另一个连接更改，请重新连接");
        }
        await this.json(entry, "configure", configureScript(root), JSON.stringify({ env, hash }));
      }
      const accepted = await this.json(entry, "shutdown", preinstalledShutdownScript(root, running), undefined, 30_000);
      if (accepted !== true && reconfigure) throw new Error("服务器刚开始了新会话，新配置暂未应用；请关闭会话后重试");
      if (accepted !== true) {
        // Only the upgrade waits: a session opened in between. The health check tries again once the server is idle.
        entry.pendingUpgrade = true;
        notice = preinstalledNotice("busy", running, upgrade!, root);
      } else {
        this.state(entry, "start", upgrade ? `已请服务器上的 HeyClaude 退出，等待启动器换用 ${upgrade}` : "已请服务器上的 HeyClaude 按新配置重启，等待平台的启动脚本拉起新进程");
        const previous = running;
        running = undefined;
        for (const end = Date.now() + PREINSTALLED_RESTART_WAIT_MS; Date.now() < end && !entry.stopped && !this.disposed;) {
          await sleep(300);
          const now = await this.remoteStatus(entry).catch(() => undefined);
          if (now && `${now.pid}:${now.startedAt}` !== `${previous.pid}:${previous.startedAt}` && now.configHash === hash) { running = now; break; }
        }
        if (!running) throw preinstalledDown(upgrade ? "服务器上的 HeyClaude 退出后没有重新启动（由镜像里的启动器负责拉起），等待平台重启"
          : "服务器上的 HeyClaude 没有按新配置重新启动（由平台的启动脚本负责拉起），等待平台重启");
        if (upgrade && running.version !== upgrade) {
          // The launcher set the new package aside (it failed its checks, or exited quickly three times) and runs the image's.
          this.record(entry, { event: "upgrade", result: "not_adopted", version: upgrade, running: running.version });
          notice = preinstalledNotice("rejected", running, upgrade, root);
        } else if (upgrade) {
          this.record(entry, { event: "upgrade", result: "running", version: running.version });
          notice = undefined;
        }
      }
    }
    if (bundle && !notice && running.version !== bundle.version && newerServer(running.version, bundle.version)) notice = preinstalledNotice("newer", running, bundle.version, root);
    entry.version = running.version;
    entry.egressIp = typeof running.egressIp === "string" && net.isIP(running.egressIp) ? running.egressIp : undefined;
    setStep("tunnel"); this.state(entry, "tunnel", "建立 SSH 桥接");
    await this.tunnel(entry, running);
    entry.relayFailures = 0; entry.retryAt = undefined;
    entry.versionNotice = notice;
    this.state(entry, "ready", notice ?? "服务器已连接");
    this.startHealthCheck(entry);
    if (entry.prunePending && running.sessions === 0) this.schedulePrune(entry);
    return this.endpoint(entry);
  }
  /**
   * Issue #22: clean up old server versions after a deploy, behind the host lock so no deploy or start on the same
   * host runs at the same time. The remote script checks again that the server has no sessions; if it has, this
   * stays pending and the health check tries again once the server is idle. Never fails the connection.
   */
  private schedulePrune(entry: Entry) {
    if (entry.pruning || this.disposed) return;
    entry.pruning = true;
    const previous = this.hostLocks.get(entry.hostKey) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(async () => {
      if (this.disposed || entry.stopped || entry.retired || !entry.prunePending) return;
      try {
        const result = await this.json(entry, "prune", pruneScript(entry.config.isolation === "preinstalled" ? await this.ensureRoot(entry) : undefined), undefined, 120_000);
        if (typeof result?.skipped === "string") { this.record(entry, { event: "prune", result: "skipped", reason: result.skipped }); return; }
        entry.prunePending = false;
        const names = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
        this.record(entry, { event: "prune", result: "done", removed: names(result?.removed).join(" ") || undefined,
          kept: names(result?.kept).join(" ") || undefined, failed: Number.isInteger(result?.failed) ? result.failed : undefined });
      } catch (error) {
        if (!this.disposed) this.record(entry, { event: "prune", result: "failed", message: (error as Error).message });
      }
    }).finally(() => { entry.pruning = false; });
    this.hostLocks.set(entry.hostKey, work);
  }
  private startHealthCheck(entry: Entry) {
    if (!entry.timer) {
      entry.timer = setInterval(() => { void this.check(entry); }, this.options.pollIntervalMs ?? 5000);
      entry.timer.unref();
    }
  }
  private async closeTunnel(entry: Entry) {
    const previous = entry.tunnel;
    entry.tunnel = undefined; entry.url = "";
    // Like `-O cancel`: no new connections; the ones already bridged run until either side closes them.
    if (previous?.bridge) { this.closeBridge(previous.bridge); return; }
    if (previous && this.masters.get(entry.socket)?.generation === previous.generation) {
      await this.run(entry, undefined, { op: "-O cancel", timeoutMs: 10_000, control: ["-O", "cancel", "-L", previous.forward] });
    }
  }
  private async remoteStatus(entry: Entry): Promise<RemoteStatus | undefined> {
    const value = await this.json(entry, "status", entry.config.isolation === "preinstalled" ? preinstalledStatusScript(await this.ensureRoot(entry)) : statusScript());
    entry.fullStatusAt = Date.now();
    if (!parseRunFile(value) || !Number.isInteger(value.sessions) || value.sessions < 0) return;
    entry.memory = readServerMemory(value.memory);
    return value;
  }
  /**
   * The server's own /status through the verified tunnel, in the shape check() expects, when it shows the very server
   * this connection verified (same process and start time, version, configuration, isolation and egress). Anything
   * else (a failed request, another answer, a stale full check) returns undefined, and the caller
   * runs the SSH status script, which also sees container and run-file state the server cannot report.
   */
  private async tunnelStatus(entry: Entry): Promise<RemoteStatus | undefined> {
    if (!(this.options.statusViaTunnel ?? process.platform === "win32")) return;
    if (!entry.tunnel || !entry.url || !entry.remoteIdentity) return;
    if (Date.now() - (entry.fullStatusAt ?? 0) >= (this.options.fullStatusMs ?? FULL_STATUS_MS)) return;
    const port = Number(/^ws:\/\/127\.0\.0\.1:(\d+)$/.exec(entry.url)?.[1]);
    const split = entry.remoteIdentity.indexOf(":");
    const expected = { pid: Number(entry.remoteIdentity.slice(0, split)), startedAt: entry.remoteIdentity.slice(split + 1) };
    if (!port || split < 1) return;
    const value = await readTunnelStatus(port, entry.token, expected);
    if (!value || value.version !== entry.version || value.configHash !== sha256(envContent(entry.config))
      || (value.isolation ?? "none") !== serverIsolation(entry.config) || (value.egress ?? "direct") !== (entry.config.egress ?? "direct")
      || !Number.isInteger(value.sessions) || (value.sessions as number) < 0) return;
    entry.memory = readServerMemory(value.memory);
    // The server reports its own listener (inside a container, a container path); the tunnel's remote end is ours.
    return { ...(value as unknown as RemoteStatus), pid: expected.pid, startedAt: expected.startedAt, version: entry.version!,
      ...(entry.remoteSocket ? { socket: entry.remoteSocket, port: undefined } : { port: entry.remotePort, socket: undefined }) };
  }
  private async localPort(): Promise<number> {
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const port = (server.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve())); return port;
  }
  private async ensureMaster(entry: Entry): Promise<void> {
    let master = this.masters.get(entry.socket);
    if (!master) { master = { generation: 0, stderr: "", stderrTotal: 0 }; this.masters.set(entry.socket, master); }
    if (master.pending) return master.pending;
    if (master.child && master.child.exitCode === null && master.child.signalCode === null && !master.child.killed) return;
    const owned = master;
    const promise = (async () => {
      await fs.rm(entry.socket, { force: true });
      // ControlMaster=yes already makes this the master; adding -M would turn it into "ask" and refuse forwards.
      const child = this.spawn(entry, ["-N"], "master");
      owned.child = child; owned.generation++; owned.stderr = "";
      this.record(entry, { event: "ssh", op: "master", result: "started" });
      let dead = false;
      child.stdin.end(); child.stdout.resume();
      // The master reports refused or failed channels here ("channel 1: open failed: ..."); tunnel() reads it back.
      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        if (owned.child === child) { owned.stderr = (owned.stderr + text).slice(-16384); owned.stderrTotal += text.length; }
        this.record(entry, { event: "ssh", op: "master", stderr: text.trim() || undefined });
      });
      child.on("error", () => { dead = true; });
      child.on("close", (code, signal) => {
        dead = true;
        this.record(entry, { event: "ssh", op: "master", result: "exited", code, signal: signal ?? undefined });
        if (owned.child !== child) return;
        owned.child = undefined;
        for (const attached of this.allEntries) if (attached.socket === entry.socket) {
          // A bridge's listener goes with the master, like a forward: the health check builds a new one.
          if (attached.tunnel?.bridge) this.closeBridge(attached.tunnel.bridge);
          attached.tunnel = undefined;
          if (!this.disposed && !attached.stopped) {
            this.state(attached, "tunnel", "SSH 连接断开，正在重新连接");
            void this.check(attached);
          }
        }
      });
      for (let i = 0; i < 100 && !dead; i++) {
        // Polled while the master authenticates; the master's own stderr carries the reason if it never comes up.
        try { await this.run(entry, undefined, { op: "-O check", timeoutMs: 1000, control: ["-O", "check"], quiet: true }); if (!dead) { this.record(entry, { event: "ssh", op: "master", result: "ready" }); return; } } catch {}
        await sleep(100);
      }
      this.record(entry, { event: "ssh", op: "master", result: dead ? "failed" : "timeout" });
      child.kill();
      // The master's own stderr says why it never came up (issue #22); a master that hangs while authenticating says nothing.
      const failure = classifySshFailure(dead ? owned.stderr : "Connection timed out", terminalSshCommand(entry.config.host));
      this.record(entry, { event: "ssh_failure", op: "master", reason: failure.reason, retry: failure.retry });
      throw sshError(failure);
    })();
    owned.pending = promise;
    try { await promise; } finally { if (owned.pending === promise) owned.pending = undefined; }
  }
  /** Issue #72 F: one tunnel build at a time per connection (a health check and an explicit connect could overlap). */
  private tunnel(entry: Entry, running: RemoteStatus): Promise<void> {
    const work = (entry.tunnelLock ?? Promise.resolve()).catch(() => {}).then(() => this.buildTunnel(entry, running));
    entry.tunnelLock = work;
    return work;
  }
  private async buildTunnel(entry: Entry, running: RemoteStatus): Promise<void> {
    if (entry.config.isolation === "preinstalled") return this.buildBridge(entry, running);
    if (running.socket && validateSocketPath(running.socket) !== entry.expectedSocket) throw new Error("服务器 socket 路径与 SSH 用户目录不一致");
    await this.ensureMaster(entry);
    const master = this.masters.get(entry.socket)!;
    const previous = entry.tunnel;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (entry.stopped || this.disposed) throw new Error("连接已关闭");
      const localPort = await this.localPort();
      const forward = running.socket ? socketForward(localPort, running.socket) : `127.0.0.1:${localPort}:127.0.0.1:${running.port}`;
      try { await this.run(entry, undefined, { op: "-O forward", timeoutMs: 10_000, control: ["-O", "forward", "-L", forward] }); }
      catch { continue; }
      // A successful -O forward only means the master listens locally; sshd refuses or fails the channel later.
      const mark = master.stderrTotal;
      const probe = await probeTunnel(localPort, entry.token, running);
      if (probe.kind !== "ok") {
        for (let i = 0; i < 10 && master.stderrTotal === mark; i++) await sleep(50);
        const unseen = master.stderrTotal - mark;
        const stderr = unseen > 0 ? master.stderr.slice(-Math.min(unseen, master.stderr.length)) : "";
        try { await this.run(entry, undefined, { op: "-O cancel", timeoutMs: 10_000, control: ["-O", "cancel", "-L", forward] }); } catch { /* The master may already be gone. */ }
        if (probe.kind === "refused") { this.record(entry, { event: "verify", result: probe.kind }); continue; }
        let remoteAnswering: boolean | undefined;
        if (tunnelNeedsRemoteCheck({ probe, stderr })) {
          try { const now = await this.remoteStatus(entry); remoteAnswering = !!now && now.pid === running.pid && now.startedAt === running.startedAt; }
          catch { remoteAnswering = undefined; }
        }
        const failure = classifyTunnelFailure({ probe, stderr, socket: !!running.socket, remoteAnswering });
        this.record(entry, { event: "verify", result: probe.kind, detail: probe.kind === "unexpected" ? probe.detail : undefined, remoteAnswering, reason: failure.reason });
        throw Object.assign(new Error(failure.message), { tunnelFailure: failure.reason });
      }
      this.record(entry, { event: "verify", result: "ok" });
      entry.tunnel = { forward, generation: master.generation }; entry.remotePort = running.port; entry.remoteSocket = running.socket;
      entry.remoteIdentity = `${running.pid}:${running.startedAt}`; entry.url = `ws://127.0.0.1:${localPort}`;
      if (previous && previous.generation === master.generation) {
        try { await this.run(entry, undefined, { op: "-O cancel", timeoutMs: 10_000, control: ["-O", "cancel", "-L", previous.forward] }); }
        catch (error) { master.child?.kill(); throw error; }
      }
      return;
    }
    throw new Error(running.socket ? "无法建立 socket SSH 隧道：本机 ssh 没能开始监听转发端口；请确认本机 OpenSSH 支持 Unix socket 转发后重试" : `无法建立 SSH 隧道；请先在终端运行 ${terminalSshCommand(entry.config.host)} 检查连接`);
  }
  /**
   * A preinstalled server's connection. Its sshd allows no forwarding (`AllowTcpForwarding no`) and the jump host only
   * reaches port 22, so instead of `-O forward` this opens a loopback listener and joins each connection to an
   * `ssh <host> -- <bridgeCommand>` process (multiplexed over the ControlMaster). The bridge program only ever connects to
   * `<root>/run/server.sock`. Verified like a forward: /status through it must show the server this flow checked.
   */
  private async buildBridge(entry: Entry, running: RemoteStatus): Promise<void> {
    if (!running.socket || validateSocketPath(running.socket) !== entry.expectedSocket) throw new Error("服务器上 HeyClaude 监听的 socket 不在预装服务器的数据目录里；请核对设置里的数据目录，或让平台检查镜像的启动脚本");
    await this.ensureMaster(entry);
    const master = this.masters.get(entry.socket)!;
    if (entry.stopped || this.disposed) throw new Error("连接已关闭");
    const previous = entry.tunnel;
    const bridge = await this.openBridge(entry);
    const probe = await probeTunnel(bridge.port, entry.token, running);
    if (probe.kind !== "ok") {
      // The bridge process ends right after the failed check; its exit status says why.
      for (let i = 0; i < 40 && bridge.children.size; i++) await sleep(50);
      this.closeBridge(bridge);
      const last = bridge.last;
      if (last?.code === 255) {
        const failure = classifySshFailure(last.stderr, terminalSshCommand(entry.config.host));
        this.record(entry, { event: "verify", result: probe.kind, reason: failure.reason });
        throw sshError(failure);
      }
      const root = this.rootOf(entry);
      const failure = probe.kind === "unexpected" ? classifyTunnelFailure({ probe, stderr: "", socket: true })
        : last?.code === 3 ? { reason: "bridge_refused" as const, message: `服务器上的 ${root}/run 或其中的 socket 不安全（符号链接、不是 socket，或不属于登录用户），桥接拒绝连接；请让平台检查镜像` }
        : last?.code === 4 ? { reason: "no_listener" as const, message: "服务器上没有进程在监听 HeyClaude 的 socket（服务可能刚刚退出，由平台的启动脚本拉起）；稍后会重新检查" }
        : probe.kind === "timeout" ? { reason: "tunnel_timeout" as const, message: "经 SSH 桥接访问服务器状态接口超时；请检查网络后重试" }
        : { reason: "tunnel_closed" as const, message: `经 SSH 桥接访问服务器失败（桥接程序退出码 ${last?.code ?? "未知"}）；请先在终端运行 ${terminalSshCommand(entry.config.host)} 检查能否登录和运行 node` };
      this.record(entry, { event: "verify", result: probe.kind, detail: probe.kind === "unexpected" ? probe.detail : undefined, code: last?.code ?? null, reason: failure.reason });
      throw Object.assign(new Error(failure.message), { tunnelFailure: failure.reason });
    }
    this.record(entry, { event: "verify", result: "ok" });
    entry.tunnel = { forward: `bridge:${bridge.port}`, generation: master.generation, bridge };
    entry.remotePort = undefined; entry.remoteSocket = running.socket;
    entry.remoteIdentity = `${running.pid}:${running.startedAt}`; entry.url = `ws://127.0.0.1:${bridge.port}`;
    if (previous?.bridge) this.closeBridge(previous.bridge);
  }
  private async openBridge(entry: Entry): Promise<Bridge> {
    const command = bridgeCommand(await this.ensureRoot(entry));
    // allowHalfOpen: a client that finishes sending still gets the rest of the answer.
    const bridge: Bridge = { server: net.createServer({ allowHalfOpen: true }), port: 0, closed: false, children: new Set() };
    bridge.server.on("connection", (local) => this.bridgeConnection(entry, bridge, local, command));
    await new Promise<void>((resolve, reject) => { bridge.server.once("error", reject); bridge.server.listen(0, "127.0.0.1", resolve); });
    bridge.server.on("error", () => {});
    bridge.port = (bridge.server.address() as net.AddressInfo).port;
    this.bridges.add(bridge);
    return bridge;
  }
  /** Stops accepting connections; existing ones keep their SSH process until either side closes (dispose kills them). */
  private closeBridge(bridge: Bridge) {
    if (bridge.closed) return;
    bridge.closed = true;
    this.bridges.delete(bridge);
    bridge.server.close();
  }
  /**
   * One local connection: an `ssh <host> -- <bridge program>` whose stdin/stdout carry the bytes. Either side closing
   * closes the other. The ControlMaster may refuse another session (the server's sshd MaxSessions, 10 by default); then the
   * connection is opened again over its own SSH login, replaying what the local side sent, as long as nothing came back yet.
   */
  private bridgeConnection(entry: Entry, bridge: Bridge, local: net.Socket, command: string) {
    local.on("error", () => {});
    local.setNoDelay(true);
    const sent: Buffer[] = [];
    let replayable = true, sentBytes = 0, localEnded = false, child: ChildProcessWithoutNullStreams | undefined;
    const start = (direct: boolean) => {
      if (this.disposed || local.destroyed) { local.destroy(); return; }
      let current: ChildProcessWithoutNullStreams;
      try { current = this.spawn(entry, [], "exec", command, direct); } catch { local.destroy(); return; }
      child = current;
      bridge.children.add(current);
      let stderr = "";
      current.stdin.on("error", () => {});
      current.stdin.on("drain", () => { if (child === current) local.resume(); });
      current.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4096); });
      current.stdout.on("data", (chunk: Buffer) => {
        replayable = false; sent.length = 0;
        if (!local.write(chunk)) { current.stdout.pause(); local.once("drain", () => current.stdout.resume()); }
      });
      for (const chunk of sent) current.stdin.write(chunk);
      if (localEnded) current.stdin.end();
      current.on("error", () => {});
      current.on("close", (code) => {
        bridge.children.delete(current);
        if (child !== current) return;
        if (!direct && replayable && code === 255 && /session request failed|session open refused/i.test(stderr) && !local.destroyed) {
          this.record(entry, { event: "bridge", result: "mux_refused" });
          start(true); return;
        }
        bridge.last = { code, stderr };
        // Only failures are logged: one line per connection would drown the log. stderr holds ssh's text and the
        // bridge's own fixed code line, never the bytes it carried.
        if (code !== 0) this.record(entry, { event: "bridge", code, stderr: stderr.trim() || undefined });
        local.end();
        setTimeout(() => local.destroy(), 1000).unref();
      });
    };
    local.on("data", (chunk: Buffer) => {
      if (replayable) { sent.push(chunk); sentBytes += chunk.length; if (sentBytes > 1024 * 1024) { replayable = false; sent.length = 0; } }
      if (child && child.exitCode === null && !child.stdin.write(chunk)) local.pause();
    });
    local.on("end", () => { localEnded = true; child?.stdin.end(); });
    local.on("close", () => {
      const current = child;
      if (current && current.exitCode === null && current.signalCode === null) {
        current.stdin.end();
        setTimeout(() => { if (current.exitCode === null && current.signalCode === null) current.kill(); }, 2000).unref();
      }
    });
    local.pause();
    // Over the ControlMaster: a dead master is brought back first instead of each connection logging in on its own.
    void this.ensureMaster(entry).then(() => { start(false); local.resume(); }, () => local.destroy());
  }
  private async check(entry: Entry, manual = false): Promise<void> {
    if (entry.checking || entry.pending || entry.stopped || entry.hostKeyChanged || this.disposed || (entry.retryAt ?? 0) > Date.now()) return;
    // Explicit reconnects (wake from sleep, the reconnect action) skip the health-check backoff, not the relay deadline.
    if (!manual && (entry.autoRetryStopped || (entry.checkRetryAt ?? 0) > Date.now())) return;
    entry.checking = true;
    try {
      // The last connect flow failed and left no tunnel: run the whole flow again, as the reconnect action would (but
      // keeping the backoff). With a tunnel still there, the ordinary check below restores it without dropping sessions.
      if (entry.flowFailed && (entry.tunnel || this.getState(entry.config.id).step !== "error")) entry.flowFailed = false;
      if (entry.flowFailed && !entry.retired) {
        if (!manual && Date.now() < (entry.nextFullConnect ?? 0)) return;
        try { await this.startConnect(entry); }
        catch (error) {
          const failures = entry.fullConnectFailures = (entry.fullConnectFailures ?? 0) + 1;
          entry.nextFullConnect = Date.now() + FULL_RECONNECT_GAP_MS[Math.min(failures, FULL_RECONNECT_GAP_MS.length) - 1];
          // connectFlow rethrows its failure without the reason; it kept it in flowCause.
          throw Object.assign(error as Error, { sshFailure: (error as { sshFailure?: unknown }).sshFailure ?? entry.flowCause });
        }
        entry.flowFailed = false; entry.fullConnectFailures = 0; entry.nextFullConnect = undefined;
        if (entry.config.authMode === "claude-login") await this.readAuthStatus(entry);
        entry.checkFailures = 0; entry.checkRetryAt = undefined; entry.autoRetryStopped = false; entry.unresponsiveSince = undefined;
        return;
      }
      const running = await this.tunnelStatus(entry) ?? await this.remoteStatus(entry);
      // A preinstalled server the platform just (re)started without any desktop configuration yet, or one this connection
      // never reached: the connect flow applies the configuration (idle servers only), as an explicit connect would.
      const configure = !!running && entry.config.isolation === "preinstalled" && running.configHash !== sha256(envContent(entry.config))
        && (!running.configHash || !entry.remoteIdentity);
      if (configure) {
        if (entry.retired) return;
        await this.startConnect(entry);
        if (entry.config.authMode === "claude-login") await this.readAuthStatus(entry);
        entry.checkFailures = 0; entry.checkRetryAt = undefined; entry.autoRetryStopped = false; entry.unresponsiveSince = undefined;
        return;
      }
      if (running && ((running.egress ?? "direct") !== (entry.config.egress ?? "direct") || (running.isolation ?? "none") !== serverIsolation(entry.config)
        || running.configHash !== sha256(envContent(entry.config)))) {
        await this.closeTunnel(entry); entry.stopped = true;
        this.state(entry, "error", "服务器配置已由另一个连接更改，请重新连接");
        return;
      }
      if (running && entry.pendingUpgrade && running.sessions === 0) entry.upgradeIdleSince ??= Date.now();
      else entry.upgradeIdleSince = undefined;
      const upgradeNow = entry.upgradeIdleSince !== undefined && Date.now() - entry.upgradeIdleSince >= (this.options.upgradeIdleMs ?? UPGRADE_IDLE_MS);
      if (!entry.retired && (!running || entry.pendingUpgrade && running.sessions === 0 && !entry.login && upgradeNow)) {
        entry.upgradeIdleSince = undefined;
        await this.startConnect(entry);
        if (entry.config.authMode === "claude-login") await this.readAuthStatus(entry);
      } else if (running && (!entry.tunnel || entry.remotePort !== running.port || entry.remoteSocket !== running.socket || entry.remoteIdentity !== `${running.pid}:${running.startedAt}`)) {
        entry.egressIp = typeof running.egressIp === "string" && net.isIP(running.egressIp) ? running.egressIp : undefined;
        // Issue #69 item 2: another client may have replaced the server with another version (same configuration, or
        // the branch above would have run). Auth scripts and tunnelStatus use this version, so follow it.
        entry.version = running.version;
        this.state(entry, "tunnel", entry.config.isolation === "preinstalled" ? "正在恢复 SSH 桥接" : "正在恢复 SSH 隧道"); await this.tunnel(entry, running); this.state(entry, "ready", "SSH 连接已恢复");
        if (entry.config.authMode === "claude-login") await this.readAuthStatus(entry);
      }
      const state = this.getState(entry.config.id);
      if (running && entry.tunnel && state.step === "error" && entry.linkError && !entry.stopped && !entry.retired) {
        // A check failed once, and this one works with the tunnel unchanged: the branches above had nothing to restore,
        // so nothing cleared the error and it stayed up until the user reconnected by hand.
        this.state(entry, "ready", "连接已恢复");
        if (entry.config.authMode === "claude-login") await this.readAuthStatus(entry).catch(() => {});
      } else if (running && state.step === "ready" && JSON.stringify(entry.memory) !== JSON.stringify(state.memory)) {
        this.state(entry, state.step, state.message, { ...state, memory: entry.memory });
      }
      entry.checkFailures = 0; entry.checkRetryAt = undefined; entry.autoRetryStopped = false; entry.unresponsiveSince = undefined;
      if (entry.prunePending && running?.sessions === 0) this.schedulePrune(entry);
    } catch (error) {
      // A check that was in flight when the manager shut down fails because its ssh was killed: not a real failure.
      if (this.disposed || entry.stopped) return;
      // Bounded and visible: back off, and stop retrying failures that only a change on the server can fix.
      const failures = entry.checkFailures = (entry.checkFailures ?? 0) + 1;
      let next: string;
      const cause = (error as { tunnelFailure?: unknown; sshFailure?: unknown }).tunnelFailure ?? (error as { sshFailure?: unknown }).sshFailure;
      const unresponsive = (error as { serviceUnresponsive?: boolean }).serviceUnresponsive === true;
      const down = (error as { preinstalledDown?: boolean }).preinstalledDown === true;
      if (!unresponsive) entry.unresponsiveSince = undefined;
      const stuckTooLong = unresponsive && Date.now() - (entry.unresponsiveSince ?? Date.now()) >= (this.options.unresponsiveStopMs ?? UNRESPONSIVE_STOP_MS);
      if (stopsRetryAtOnce(cause) || isDefinitiveFailure(cause) && failures >= DEFINITIVE_TUNNEL_RETRIES || stuckTooLong) {
        entry.autoRetryStopped = true; entry.checkRetryAt = undefined; entry.hostKeyChanged = stopsRetryAtOnce(cause);
        next = "已停止自动重试；处理后请在“设置 → 服务器”重新连接";
      } else {
        const delay = checkRetryDelay(failures, this.options.pollIntervalMs, this.options.inUse?.(entry.config.id) === true);
        entry.checkRetryAt = Date.now() + delay;
        next = `第 ${failures} 次失败，${delay >= 60_000 ? `${Math.round(delay / 60_000)} 分钟` : `${Math.max(1, Math.round(delay / 1000))} 秒`}后自动重试`;
      }
      const reason = unresponsive || down ? (error as Error).message : `${entry.retryAt ? "中转不可用" : "重新连接失败"}：${(error as Error).message}`;
      this.state(entry, "error", `${reason}（${next}）`, { problem: { reason, retryStopped: entry.autoRetryStopped === true }, ...(unresponsive ? { serviceUnresponsive: true } : {}) });
      entry.linkError = true;
    }
    finally { entry.checking = false; }
  }
  async reconnect(id: string): Promise<void> { const entry = this.entries.get(id); if (entry) await this.check(entry, true); }

  /**
   * Issue #62: the user asked to restart a managed container whose server does not answer. The remote script checks
   * again (label, still running, still silent) under the start lock; a server that answers by then is left alone.
   * Then the ordinary connect flow starts a fresh container. Ends every session on that server, so only on request.
   */
  async restartService(id: string): Promise<RemoteEndpoint> {
    const entry = this.entries.get(id);
    if (!entry || entry.retired || this.disposed) throw new Error("服务器连接已更改，请重新连接");
    if (entry.config.isolation === "preinstalled") throw new Error("预装服务器由平台管理，应用不重启它；服务无应答时请联系平台");
    if (entry.config.isolation !== "container" || entry.config.egress === "relay") throw new Error("只有容器方式（直连）的受管服务可以在这里重启");
    if (entry.pending) await entry.pending.catch(() => {});
    const previous = this.hostLocks.get(entry.hostKey) ?? Promise.resolve();
    const flow = previous.catch(() => {}).then(async () => {
      this.state(entry, "start", "正在重启无应答的服务");
      try {
        const result = await this.json(entry, "restart-service", restartUnresponsiveScript(), undefined, 60_000);
        this.record(entry, { event: "restart_service", result: result?.removed === true ? "removed" : typeof result?.reason === "string" ? result.reason : "skipped" });
      } catch (error) {
        const message = `重启服务失败：${(error as Error).message}`;
        this.state(entry, "error", message, { serviceUnresponsive: true });
        throw new Error(message);
      }
      await this.closeTunnel(entry).catch(() => {});
    });
    this.hostLocks.set(entry.hostKey, flow);
    await flow;
    entry.stopped = false; entry.unresponsiveSince = undefined;
    entry.checkFailures = 0; entry.checkRetryAt = undefined; entry.autoRetryStopped = false;
    return this.startConnect(entry);
  }

  private async authEntry(config: SshConnection, resolvedHost?: string): Promise<Entry> {
    await this.connect(config, resolvedHost);
    const entry = this.entries.get(config.id);
    if (!entry || entry.config.host !== config.host || entry.retired || entry.stopped) throw new Error("服务器连接已更改，请重新连接");
    return entry;
  }

  async connectWithAuth(config: SshConnection, resolvedHost?: string) {
    const entry = await this.authEntry(config, resolvedHost);
    const authStatus = await this.readAuthStatus(entry);
    return { ...this.endpoint(entry), authStatus };
  }

  async authStatus(config: SshConnection): Promise<RemoteAuthStatus> {
    return (await this.connectWithAuth(config)).authStatus;
  }

  private async readAuthStatus(entry: Entry, retried = false): Promise<RemoteAuthStatus> {
    if (entry.retired || entry.stopped) return "unknown";
    // Issue #72 F: a login in progress no longer answers "unknown" for up to 10 minutes: the credentials already on the
    // server still decide, read without touching the login's own state (its link and code prompt stay as they are).
    const during = entry.login;
    const seq = entry.authSeq = (entry.authSeq ?? 0) + 1;
    const before = this.getState(entry.config.id);
    let status: RemoteAuthStatus = "unknown";
    let detail: string | undefined;
    try {
      // The CLI also exits 1 for a confirmed logout. Only its explicit boolean is authoritative.
      const output = await this.run(entry, authScript("status", entry.config.isolation, entry.version, await this.authConfig(entry)),
        { op: "auth-status", timeoutMs: 65_000, allowExitOne: true, logStderr: false });
      const failure = outputError(output);
      if (failure) throw operationError(failure);
      const parsed = JSON.parse(output);
      if (parsed?.loggedIn === true) status = "logged-in";
      if (parsed?.loggedIn === false) status = "logged-out";
    } catch (error) {
      // Issue #69 item 2: the version this connection remembers is gone (another client upgraded the server and cleaned
      // up). Run the connect flow once, which learns the running version, and ask again.
      if ((error as { remoteCode?: string }).remoteCode === "bundle_missing" && !retried && !entry.retired && !entry.stopped && !this.disposed) {
        this.record(entry, { event: "auth-status", result: "bundle_missing" });
        try { await this.startConnect(entry); } catch { /* The connect flow shows its own error. */ }
        if (entry.authSeq === seq) return this.readAuthStatus(entry, true);
      }
      // Parsing exceptions can quote CLI output. Keep only our classified SSH/relay diagnostics.
      if (!(error instanceof SyntaxError)) detail = (error as Error).message;
    }
    if (entry.retired || entry.stopped) return "unknown";
    if (during || entry.login) return entry.login === during && !detail ? status : "unknown";
    // Issue #72 F: only a later check makes this answer stale. The state object also changes when a health check
    // refreshes the memory figures, which used to drop the answer and leave "unknown" (sessions could not start).
    // A move to another step (error, reconnecting, login) still wins over this answer.
    const now = this.getState(entry.config.id);
    if (entry.authSeq !== seq || now.step !== before.step) return now.authStatus ?? "unknown";
    const message = detail ? AUTH_MESSAGE.unknown + "。" + detail : AUTH_MESSAGE[status];
    this.state(entry, "ready", status === "logged-out" ? message : [message, entry.versionNotice].filter(Boolean).join(" · "), { authStatus: status });
    if (detail && entry.config.egress === "relay") throw new Error(message);
    return status;
  }
  private cancelLogin(entry: Entry) {
    const child = entry.login;
    entry.login = undefined; entry.loginView = undefined; clearTimeout(entry.loginTimer);
    child?.stdin.end(); child?.kill();
  }
  /**
   * Issue #69 item 2: follow the running server's version before an auth script uses it, when it is the same
   * configuration this connection verified (another client may have upgraded it since).
   */
  private followVersion(entry: Entry, running: RemoteStatus | undefined) {
    if (running && running.configHash === sha256(envContent(entry.config)) && (running.isolation ?? "none") === serverIsolation(entry.config)
      && (running.egress ?? "direct") === (entry.config.egress ?? "direct")) entry.version = running.version;
  }
  /** Issue #72 F: the user can stop a login that is waiting (for the code, or for up to 10 minutes). */
  async authCancel(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry?.login) return;
    this.cancelLogin(entry);
    this.record(entry, { event: "ssh", op: "auth-login", result: "cancelled" });
    this.state(entry, "ready", "已取消 Claude 登录");
    if (entry.config.authMode === "claude-login") await this.readAuthStatus(entry).catch(() => "unknown");
  }
  async authLogin(config: SshConnection): Promise<void> {
    const entry = await this.authEntry(config);
    this.cancelLogin(entry);
    this.followVersion(entry, await this.remoteStatus(entry).catch(() => undefined));
    const child = this.spawn(entry, [], "exec", authScript("login", entry.config.isolation, entry.version, await this.authConfig(entry))); entry.login = child;
    this.state(entry, "login", "正在启动 Claude 登录");
    let pending = "", done = false, failure: string | undefined, detail: string | undefined;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (entry.login !== child || failure) return;
      pending += chunk;
      let end;
      while ((end = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (line === "HEYCLAUDE_LOGIN_DONE") done = true;
        else if (line.startsWith("HEYCLAUDE_LOGIN_DETAIL ")) {
          // What the CLI last showed (already redacted on the server), for the connection log only.
          try { const value: unknown = JSON.parse(line.slice("HEYCLAUDE_LOGIN_DETAIL ".length)); if (typeof value === "string") detail = value.slice(0, 1800); } catch { /* ignore */ }
        }
        else if (line.startsWith("HEYCLAUDE_LOGIN_FAILED ")) {
          const code = line.slice("HEYCLAUDE_LOGIN_FAILED ".length);
          failure = Object.hasOwn(loginFailures, code) ? loginFailures[code] : loginFailures.cli_exit;
          return;
        } else if (!done && line.startsWith("HEYCLAUDE_LOGIN_URL ")) {
          const url = allowedLoginUrl(line.slice("HEYCLAUDE_LOGIN_URL ".length));
          if (url && url !== entry.loginView?.loginUrl) {
            entry.loginView = { loginUrl: url, needsCode: true };
            this.state(entry, "login", "登录链接已就绪");
          }
        }
      }
      if (pending.length > 32768) { failure = loginFailures.cli_exit; child.kill(); }
    });
    child.stderr.resume();
    child.stdin.on("error", () => {});
    child.on("error", () => { failure = "Claude 登录失败：无法启动 SSH"; });
    child.on("close", (code) => {
      this.record(entry, { event: "ssh", op: "auth-login", code, ...(detail ? { detail } : {}) });
      if (entry.login !== child) return;
      entry.login = undefined; entry.loginView = undefined; clearTimeout(entry.loginTimer);
      if (entry.stopped) return;
      if (failure || !done || code !== 0) this.state(entry, "error", failure ?? loginFailures.cli_exit);
      else void this.readAuthStatus(entry).catch(() => {});
    });
    entry.loginTimer = setTimeout(() => { if (entry.login === child) { this.cancelLogin(entry); this.state(entry, "error", "Claude 登录超时，请重新登录"); } }, 10 * 60_000);
    entry.loginTimer.unref();
  }
  async authCode(id: string, code: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry?.login || !entry.loginView?.needsCode) throw new Error("没有等待授权码的 Claude 登录");
    if (typeof code !== "string" || !code.trim() || code.length > 4096 || /[\r\n\x00-\x1f\x7f]/.test(code)) throw new Error("请输入有效的单行授权码");
    entry.login.stdin.write(`${code.trim()}\n`);
    entry.loginView = { ...entry.loginView, needsCode: false };
    this.state(entry, "login", "正在验证 Claude 授权码");
  }
  async authLogout(config: SshConnection): Promise<void> {
    const entry = await this.authEntry(config);
    this.cancelLogin(entry);
    const running = await this.remoteStatus(entry);
    // Issue #72 F: without an answer the session count is unknown; never delete the credentials on a guess.
    if (!running) throw new Error("读不到服务器状态，无法确认服务器上没有会话，未退出 Claude 登录；请重新连接后再试");
    this.followVersion(entry, running);
    if (running.sessions) throw new Error(`服务器上还有 ${running.sessions} 个会话（包括刚断开、5 分钟内还能接回的），请关掉它们或等几分钟后再退出 Claude 登录`);
    await this.run(entry, authScript("logout", entry.config.isolation, entry.version, await this.authConfig(entry)), { op: "auth-logout", timeoutMs: 65_000, logStderr: false });
    await this.readAuthStatus(entry);
  }
  /**
   * Issue #62: a ControlMaster outlives an app that was killed or crashed (it does not read stdin, and `-N` writes
   * nothing), keeping its SSH login and loopback forwards open until the network or the server drops it. Control
   * sockets are named per launch (`instance`), so any socket in `<dataDir>/ssh/` that is not this manager's belongs to
   * an earlier launch: its master is asked to exit through the socket itself (`-O exit`, which only reaches a master
   * listening on that file, never another process that happens to reuse a pid), and the file is removed. The
   * single-instance lock keeps a second app on the same data directory from running at the same time. Not on Windows,
   * where Node's job object already ends child processes with the app. Returns how many masters exited.
   */
  async reapStaleMasters(): Promise<number> {
    if (process.platform === "win32" || this.disposed) return 0;
    const dir = path.join(this.options.dataDir, "ssh");
    let names: string[];
    try {
      if ((await fs.lstat(dir)).isSymbolicLink()) return 0;
      names = await fs.readdir(dir);
    } catch { return 0; }
    let exited = 0;
    for (const name of names) {
      const file = path.join(dir, name);
      if (!/^[0-9a-f]{12}$/.test(name) || this.masters.has(file) || [...this.allEntries].some((entry) => entry.socket === file)) continue;
      try { if (!(await fs.lstat(file)).isSocket()) continue; } catch { continue; }
      if (await this.exitStaleMaster(file)) exited++;
      await fs.rm(file, { force: true }).catch(() => {});
    }
    return exited;
  }
  private exitStaleMaster(socket: string): Promise<boolean> {
    return new Promise((resolve) => {
      // Talks to the control socket only: no config file, no host lookup; the destination is a placeholder.
      const child = spawn(this.options.sshBinary ?? "ssh", ["-F", "/dev/null", "-o", "BatchMode=yes", "-o", "ControlMaster=no", "-S", socket, "-O", "exit", "--", "heyclaude-stale-master"],
        { env: this.options.sshEnv ?? process.env, stdio: "ignore" });
      const timer = setTimeout(() => { child.kill(); resolve(false); }, 5000);
      child.on("error", () => { clearTimeout(timer); resolve(false); });
      child.on("close", (code) => { clearTimeout(timer); resolve(code === 0); });
    });
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const entry of this.allEntries) {
      entry.stopped = true; clearInterval(entry.timer); this.cancelLogin(entry);
    }
    for (const bridge of [...this.bridges]) this.closeBridge(bridge);
    const children = [...this.processes];
    const closing = children.map((child) => new Promise<void>((resolve) => { child.once("close", () => resolve()); child.kill(); }));
    await Promise.race([Promise.all(closing), sleep(2000)]);
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}
