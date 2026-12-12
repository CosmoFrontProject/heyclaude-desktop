// Issue #15: <userData>/update/state.json (0600, directory 0700): release numbers, labels, times, result codes, a
// short local error text and the device ID the rollout list names. After UniProject relay/internal/update/state.go.
import { randomBytes } from "node:crypto";
import path from "node:path";
import { isObject, readStateFile, writePrivateAtomic } from "../state-files";
import { formatLocalTime } from "../../shared/time";
import { DEVICE_RE, isFailure, RESULT_CODES, VERSION_RE, type ResultCode } from "./manifest";

export interface ChangeRecord { app?: string; fromRelease: number; fromVersion: string; toRelease: number; toVersion: string; at: number; shown: boolean }
export interface PendingChange { kind: "update"; release: number; version: string; staged: string; at: number; manifestHash?: string }

export interface WindowsHandoff { id: string; app: string; pid?: number; kind: "update"; change: ChangeRecord }
/** Issue #72 G: a download that arrived but could not be installed; the same signed offer is not downloaded again for a day. */
export interface NoRetry { manifestHash: string; at: number; code: ResultCode; error?: string }

export interface UpdateState {
  windowsHandoff?: WindowsHandoff;
  deviceId: string;
  /** The user switched automatic checks off in the settings (manual checks still work). */
  disabled?: boolean;
  lastRun?: number;
  lastResult?: ResultCode;
  /** Printable ASCII only, at most 200 bytes (sanitizeText): it can carry names and reason phrases from the network. */
  lastError?: string;
  showInstallError?: boolean;
  /** First failure of the current run of failures. */
  failSince?: number;
  /** The newest release number a verified manifest has offered: anything older is a replay (stale). */
  latestSeen?: number;
  manifestExpires?: number;
  pending?: PendingChange;
  /** Issue #72 G: releases up to this number are not staged (不换这一版, or the user put an older release back by hand). */
  skipRelease?: number;
  noRetry?: NoRetry;
  installed?: ChangeRecord;
  failureShownAt?: number;
  expiredShownAt?: number;
}

export const FAILURE_NOTICE_AFTER_MS = 24 * 3600_000;
export const NOTICE_EVERY_MS = 24 * 3600_000;

export const newDeviceId = () => `hc-${randomBytes(5).toString("hex")}`;
export const stateFile = (dir: string) => path.join(dir, "state.json");

const int = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : undefined;
const time = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
const label = (v: unknown) => typeof v === "string" && VERSION_RE.test(v) ? v : undefined;

function change(v: unknown): ChangeRecord | undefined {
  if (!isObject(v)) return undefined;
  const r = { fromRelease: int(v.fromRelease), fromVersion: label(v.fromVersion), toRelease: int(v.toRelease), toVersion: label(v.toVersion), at: time(v.at) };
  return Object.values(r).every((x) => x !== undefined) ? { ...(r as Omit<ChangeRecord, "shown">), shown: v.shown === true, ...(typeof v.app === "string" && path.isAbsolute(v.app) && { app: v.app }) } : undefined;
}

function pending(v: unknown): PendingChange | undefined {
  if (!isObject(v)) return undefined;
  const release = int(v.release), version = label(v.version), at = time(v.at);
  if (!release || !version || !at) return undefined;
  if (v.kind === "update" && typeof v.staged === "string" && path.isAbsolute(v.staged)) return { kind: "update", release, version, staged: v.staged, at,
    ...(typeof v.manifestHash === "string" && /^[0-9a-f]{64}$/.test(v.manifestHash) && { manifestHash: v.manifestHash }) };
  return undefined;
}

/** Keep only well-formed fields: a hand-edited or older file never breaks the updater, it only forgets. */
export function normalizeState(v: unknown): UpdateState {
  const s = isObject(v) ? v : {};
  const out: UpdateState = { deviceId: typeof s.deviceId === "string" && DEVICE_RE.test(s.deviceId) ? s.deviceId : newDeviceId() };
  if (s.showInstallError === true) out.showInstallError = true;
  if (s.disabled === true) out.disabled = true;
  const set = <K extends keyof UpdateState>(k: K, value: UpdateState[K] | undefined) => { if (value !== undefined) out[k] = value; };
  set("lastRun", time(s.lastRun));
  set("lastResult", RESULT_CODES.includes(s.lastResult as ResultCode) ? s.lastResult as ResultCode : undefined);
  set("lastError", typeof s.lastError === "string" ? sanitizeText(s.lastError, 200) : undefined);
  set("failSince", time(s.failSince));
  set("latestSeen", int(s.latestSeen));
  set("manifestExpires", time(s.manifestExpires));
  set("pending", pending(s.pending));
  set("skipRelease", int(s.skipRelease) || undefined);
  const nr = s.noRetry;
  if (isObject(nr) && typeof nr.manifestHash === "string" && /^[0-9a-f]{64}$/.test(nr.manifestHash) && time(nr.at)
      && ["hash", "selfcheck", "install"].includes(nr.code as string)) {
    out.noRetry = { manifestHash: nr.manifestHash, at: nr.at as number, code: nr.code as ResultCode,
      ...(typeof nr.error === "string" && { error: sanitizeText(nr.error, 200) }) };
  }
  const h = s.windowsHandoff;
  if (isObject(h) && typeof h.id === "string" && /^[0-9a-f]{12}$/.test(h.id) && typeof h.app === "string" && path.isAbsolute(h.app)
      && h.kind === "update") {
    const c = change(h.change);
    if (c) out.windowsHandoff = { id: h.id, app: h.app, pid: int(h.pid) || undefined, kind: h.kind, change: c };
  }
  set("installed", change(s.installed));
  set("failureShownAt", time(s.failureShownAt));
  set("expiredShownAt", time(s.expiredShownAt));
  return out;
}

/** A missing file is a fresh state (with a new device ID); an unreadable one is set aside by readStateFile. */
export function loadState(dir: string): UpdateState {
  return readStateFile(stateFile(dir), (data) => normalizeState(JSON.parse(data.toString("utf8")))) ?? normalizeState({});
}

export function saveState(dir: string, state: UpdateState): void {
  writePrivateAtomic(stateFile(dir), JSON.stringify(state, null, 2) + "\n");
}

/** Printable ASCII only, cut to n bytes: error texts can carry names from the network and end up on screen. */
export function sanitizeText(s: string, n: number): string {
  let out = "";
  for (let i = 0; i < s.length && out.length < n; i++) {
    const c = s.charCodeAt(i);
    out += c >= 0x20 && c <= 0x7e ? s[i] : "?";
  }
  return out;
}

/** Local helper failures are stored as stable ASCII codes alongside existing sanitized diagnostics. */
export function displayUpdateError(error?: string) {
  const windows: Record<string, string> = {
    "win-wait": "等待原进程退出超时", "win-expired": "清单已过期", "win-move": "目录改名失败，请检查占用和写入权限",
    "win-source": "待换入的便携包已改变或不完整", "win-result": "无法保存替换结果", "win-restart": "新版启动失败", "win-restore": "目录还原未完成，请检查应用旁的备份",
    "win-no-result": "替换进程没有写入结果", "win-version": "运行版本与替换目标不一致", "win-start": "无法启动替换进程",
  };
  return error && (Object.hasOwn(windows, error) ? windows[error] : error);
}

/** A time in the future (a clock that was ahead) counts as long ago, so it cannot silence notices or checks. */
export const since = (now: number, t: number | undefined) => !t || t > now ? Number.MAX_SAFE_INTEGER : now - t;

export function recordResult(s: UpdateState, now: number, code: ResultCode, error?: unknown): void {
  s.lastRun = now;
  s.lastResult = code;
  delete s.lastError;
  if (error !== undefined) s.lastError = sanitizeText(String((error as Error)?.message ?? error), 200);
  if (isFailure(code)) { if (!s.failSince || s.failSince > now) s.failSince = now; }
  else delete s.failSince;
}

/** Chinese text for a result code (settings and notices). */
export const RESULT_TEXT: Record<ResultCode, string> = {
  none: "还没检查过", ok: "已是最新", staged: "新版本已下载并核对，退出时换上", installed: "已换上新版本",
  rollout: "有新版本，还没放给这台电脑", platform: "新版本没有本机平台的文件",
  expired: "更新信息已过期，不从它安装", stale: "更新源给的发布比这台电脑见过的还旧（可能是重放或撤回），不装已下载的版本",
  skipped: "有新版本，按你的选择不装这一版（点“立即检查”会重新下载）", locked: "另一个 heyClaude 进程正在检查更新，这次没有检查",
  net: "连不上更新源", tls: "更新源的证书校验失败", http: "更新源返回了错误", format: "release.json 格式不对",
  signature: "签名校验失败", manifest: "清单内容不合规", download: "下载失败或大小不符", hash: "下载的文件校验和不符",
  selfcheck: "新版本自检没通过", install: "无法替换应用",
};

/**
 * The quiet lines the window shows, and marks them shown: once after an update took effect (only
 * when the new release is the one running), and at most once a day while checks keep failing for over 24 hours or
 * the update information has expired.
 */
export function takeNotices(s: UpdateState, now: number, running: number, runningVersion: string, app?: string): string[] {
  const out: string[] = [];
  const at = (t: number) => formatLocalTime(t);
  if (s.showInstallError) {
    out.push(`上次退出时无法替换应用，仍在用 ${runningVersion}（${displayUpdateError(s.lastError) ?? "原因未知"}）。`);
    delete s.showInstallError;
  }
  const justInstalled = (r: ChangeRecord) => !r.shown && r.toRelease === running &&
    (!r.app || (!!app && path.win32.relative(r.app, app) === "" && r.toVersion === runningVersion));
  if (s.installed && justInstalled(s.installed)) {
    out.push(`已更新至 ${s.installed.toVersion}`);
    s.installed.shown = true;
  }
  if (isFailure(s.lastResult) && s.failSince && s.failSince <= now && now - s.failSince >= FAILURE_NOTICE_AFTER_MS
    && since(now, s.failureShownAt) >= NOTICE_EVERY_MS) {
    out.push(`自动更新从 ${at(s.failSince)} 起一直没成功（${RESULT_TEXT[s.lastResult!]}），仍在用 ${runningVersion}。请告诉维护者。`);
    s.failureShownAt = now;
  }
  if (s.manifestExpires && now > s.manifestExpires && since(now, s.expiredShownAt) >= NOTICE_EVERY_MS) {
    out.push(`更新信息已于 ${at(s.manifestExpires)} 过期，仍在用 ${runningVersion}。请告诉维护者。`);
    s.expiredShownAt = now;
  }
  return out;
}
