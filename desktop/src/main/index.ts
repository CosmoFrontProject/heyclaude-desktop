import { MobileController } from "./mobile/controller";
import { MobileFailure } from "./mobile/calls";
import type { MobileHost } from "./mobile/host";
import { MOBILE_PROTOCOL, type SessionSnapshot } from "../shared/mobile-protocol";
import { RunQueue, occupiesRunSlot } from "./run-queue";
import { loadInstallId } from "./install-id";
import { TaskRunGuard } from "./task-run";
import { DEFAULT_MAX_RUNNING } from "../shared/run-limit";
import { AUTH_MESSAGE, DEFAULT_PREINSTALLED_ROOT } from "../shared/connections";
import { MODEL_ID, EFFORT_LEVELS, PROTOCOL_VERSION } from "../../../src/protocol";
import { PeerDirectory, type PeerSession } from "./session-peers";
import type { FirstMessage } from "../shared/types";
import { isClaudeUrl } from "../../../src/client/claude-network";
import { PreviewManager } from "./preview/manager";
import { captureWindow } from "./preview/window-capture";
import type { WindowCaptureService } from "./preview/types";
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, nativeTheme, Notification, powerMonitor, powerSaveBlocker, protocol, session as electronSession, shell, type IpcMainInvokeEvent } from "electron";
import { execFile, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { LiveSession, queryTranscriptInfo, type SessionConfig } from "./session";
import { setTimeout as delay } from "node:timers/promises";
import { LastSessionStore, expiredRecord, resumeFailure, resumeRetryDelay, shouldAutoResume } from "./last-session";
import { forkPlan } from "./fork";
import { sendSideQuestion } from "./side-question";
import { checkImageCount, userImageFromBytes } from "../../../src/user-images";
import { envContent, openLogFolder, RemoteManager } from "./remote";
import { fetchCatalog } from "./remote/catalog";
import { conflictingHostUse, type HostUse } from "./remote/host-conflict";
import { readSshConfig, sshHostKey } from "./remote/ssh-config";
import { connectionIdentity, resolveSessionConnection, sessionConnectionMeta } from "./session-connection";
import { syncSpaceSchedulers } from "./space-schedulers";
import { Scheduler, firstRun, validateSchedule } from "./scheduler";
import { describeCron } from "./cron";
import { recordNotification } from "./notifications";
import { NotificationCenter, dockBadge, turnEndNotice, type AppNotice } from "./notification-center";
import { MAC_SOUNDS, SoundCue, type SoundKind } from "./attention-sound";
import { testLoopback } from "./connection-settings";
import { ServerSpace, reapSpaces, spaceIds, stateDirectories, UNASSIGNED } from "./server-space";
import { migrateSpaces } from "./space-migration";
import { feedbackBody, feedbackUrl, parseFeedback, sanitizeDiagnostics } from "./feedback";
import { runFileAction, vscodeUrl, windowsEditorCommand } from "./file-actions";
import { exportFileName, sessionMarkdown } from "../shared/export-markdown";
import { removeStaleTemporaries, reportStateWarning, takeStateWarnings, tightenAppStatePermissions } from "./state-files";
import { sessionKeepsAwake } from "./power-block";
import { claimSingleInstance } from "./single-instance";
import { commandEnvironmentReady, startCommandEnvironment } from "./login-environment";
import { selfCheck } from "./self-check";
import { IDLE_DISCONNECT_MS, idleSessionsToDisconnect } from "./idle-sessions";
import { sweepStaleTaskDirs } from "../../../src/client/background";
import { Workspace } from "../../../src/client/tools";
import { assertWorkspaceAllowed } from "../../../src/client/workspace-safety";
import { WorkspaceFiles } from "./workspace-files";
import { selectConversation, targetSession } from "./session-target";
import { formatLocalTime } from "../shared/time";
import { restoredTodos } from "../shared/todos";
import { restoredTasks } from "../shared/task-records";
import * as store from "./store";
import { autoArchiveDue } from "../shared/session-archive";
import { compiledBuild, SELF_CHECK_FLAG, selfCheckLine } from "./update/build-info";
import { bundleOf } from "./update/bundle";
import { UpdateController } from "./update/controller";
import { TerminalManager, type PtySpawn } from "./terminal";
import { importIntoWorkspace } from "./workspace-import";
import { sortPickedFiles } from "./attach-files";
import { LocalSkillsCatalog } from "./local-skills";
import { PREVIEW_SCHEME, PreviewServer, previewType, subframeMayNavigate } from "./file-preview";
import { previewDocument } from "./document-preview";
import { DEFAULT_EFFORT, concreteEffort } from "../shared/effort";
import type { Connection, Decision, FileAction, ForkKind, MainEvent, Mode, QuestionAnswer, RemoteState, SavedSession, Schedule, SessionMeta, SessionView, SettingsPatch, ScheduledTask, TaskDraft, SchedulerPrefs, SshConnection } from "../shared/types";

import { pluginSchemes, pluginSessionServices, pluginWindowPreferences, registerPluginSwitch, startPlugins, type Plugins } from "./plugins/bootstrap";

let plugins: Plugins | undefined; // HEYCLAUDE_PLUGINS=1 only (plugins/bootstrap.ts)
const here = path.dirname(fileURLToPath(import.meta.url));
// Issue #15: the updater runs a staged release's executable with this switch to read its release number, label and
// update source. Nothing else happens in that process: no window, no single-instance lock, a throwaway data folder.
const updateSelfCheck = process.argv.includes(SELF_CHECK_FLAG);
if (updateSelfCheck) {
  app.dock?.hide();
  const scratch = mkdtempSync(path.join(os.tmpdir(), "heyclaude-selfcheck-"));
  app.setPath("userData", scratch);
  process.stdout.write(selfCheckLine(compiledBuild()) + "\n", () => { rmSync(scratch, { recursive: true, force: true }); app.exit(0); });
}
const testing = !!process.env.HEYCLAUDE_USER_DATA;
if (testing && !updateSelfCheck) app.setPath("userData", process.env.HEYCLAUDE_USER_DATA!);
// Only the first launch proceeds; a second one raises the open window (see raiseMainWindow) and exits below.
const primaryInstance = !updateSelfCheck && claimSingleInstance(app, raiseMainWindow, { testing });
// File preview (images, PDF, HTML from the workspace): a private scheme, registered before the app is ready. Standard
// and secure so the PDF viewer can load from it; no fetch, no CORS: only <img> and <iframe> in this window use it.
protocol.registerSchemesAsPrivileged([{ scheme: PREVIEW_SCHEME, privileges: { standard: true, secure: true, stream: true } }, ...pluginSchemes()]);
const previews = new PreviewServer();
if (!primaryInstance && !updateSelfCheck) app.exit(0);
let appReady = false; // the startup block has registered its IPC handlers and may create windows
const AWAY_TIMEOUT_MS = Number(process.env.HEYCLAUDE_AWAY_TIMEOUT_MS) || 10 * 60_000;
// Issue #68: an unattended run whose last turn ended is over once only background commands, monitors or held events
// keep it open this long (they are then stopped); a run whose session cannot reconnect for this long is given up.
const TASK_LINGER_MS = Number(process.env.HEYCLAUDE_TASK_LINGER_MS) || 30 * 60_000;
const TASK_RECONNECT_MS = Number(process.env.HEYCLAUDE_TASK_RECONNECT_MS) || 30 * 60_000;

let win: BrowserWindow | null = null;
const uiPreviews = new PreviewManager({ testing });
/** Tests only: a fixed picture instead of the screen (no screen recording permission, nothing of the real desktop). */
const testCapture: WindowCaptureService | undefined = testing && process.env.HEYCLAUDE_TEST_WINDOW_CAPTURE ? async (title) => {
  if (!title.toLowerCase().includes("game")) return { ok: false, text: `No window title contains ${JSON.stringify(title)} (1 window is open; their titles are not listed).`, userText: `没有找到标题包含“${title}”的窗口。` };
  const pixels = Buffer.alloc(64 * 48 * 4);
  for (let i = 0; i < pixels.length; i += 4) pixels.set([0x20, 0xc0, 0x40, 0xff], i);
  const data = nativeImage.createFromBitmap(pixels, { width: 64, height: 48 }).toPNG();
  return { ok: true, capture: { data, mimeType: "image/png", width: 64, height: 48, title: "Test Game Window", matches: 1 } };
} : undefined;
const live = new Set<LiveSession>();
// Issue #72 B: a turn holds its slot while it runs on the server (also while reconnecting), not while it waits for the user.
const runQueue = new RunQueue(() => [...live].filter(occupiesRunSlot).length);
const releasing = new Map<string, Promise<void>>();
// Last time each live session did or showed anything; idle ones give their server process back (idle-sessions.ts).
const lastActive = new WeakMap<LiveSession, number>();
// Conversations whose turn ended while you were looking at another one: a blue dot in the sidebar until you open them.
const unread = new Set<string>();
const touch = (session: LiveSession | null) => { if (session) lastActive.set(session, Date.now()); };
const completedRuns = new WeakSet<LiveSession>();
// Issue #68: each unattended run's exits (task-run.ts): background work alone, or no connection, cannot keep it open.
const runGuards = new WeakMap<LiveSession, TaskRunGuard>();
let current: LiveSession | null = null; // the live session on screen, if any
let view: SessionView = { meta: null, items: [], status: "idle", live: false };
let selectedId: string;
let lastSession: LastSessionStore;
interface AutoResume {
  controller: AbortController;
  saved: SavedSession;
  session?: LiveSession;
  startup?: boolean;
  available?: boolean;
  statusChanged?: () => void;
  /** Settles when the attempt ends: the live session on success, a rejection when it is cancelled or fails. */
  done: Promise<LiveSession>;
  finish(session?: LiveSession): void;
}
let autoResume: AutoResume | undefined;
// Issue #62: read (or made) on first use, after the data directory is settled.
let installIdValue: string | undefined;
const installId = () => installIdValue ??= loadInstallId(app.getPath("userData"));
let startAutoResume: (() => void) | undefined;
const spaces = new Map<string, ServerSpace>();
const schedulers = new Map<string, Scheduler>();
function space(id = selectedId) {
  let value = spaces.get(id);
  if (!value) { value = new ServerSpace(app.getPath("userData"), id); spaces.set(id, value); }
  return value;
}
const activeScheduler = () => {
  const scheduler = schedulers.get(selectedId);
  if (!scheduler) throw new Error("请先添加服务器");
  return scheduler;
};
const inSpace = (id = selectedId) => [...live].filter(s => s.meta.connectionId === id && s !== autoResume?.session);
const flushDrafts = () => spaces.forEach(s => s.drafts.flush());
type SessionAux = NonNullable<SessionView["aux"]>;
const quotaCache = new Map<string, NonNullable<SessionAux["subscription"]>>();
const modelCatalogs = new Map<string, NonNullable<SessionAux["model"]>>();
// The last command list each server sent, so the start page's / menu works before a session exists.
const commandCatalogs = new Map<string, NonNullable<SessionAux["commands"]>>();
// Local skills (local-skills.ts): the user's own ~/.claude/skills, while the setting is on (it is unless turned off).
// The setting is asked on every read call and display update, so it is kept here and follows applySettings.
let localSkillsOn: boolean | undefined;
const localSkills = new LocalSkillsCatalog({ enabled: () => localSkillsOn ??= store.getSettings().localSkills !== false });
// Servers that took a session's local skills, so the start page's / menu can list them before a session exists.
const skillServers = new Set<string>();
function startPageAux() {
  const subscription = quotaCache.get(selectedId);
  const skills = skillServers.has(selectedId) ? localSkills.list().map(({ name, description }) => ({ name, description })) : [];
  return { tasks: [], subscription, model: modelCatalogs.get(selectedId), commands: commandCatalogs.get(selectedId), ...(skills.length ? { localSkills: skills } : {}) };
}
/** A conversation's display data with its server's command list until its own session reports one. */
function withCommands(aux: SessionAux, connectionId: string | undefined): SessionAux {
  if (aux.commands?.length || !connectionId) return aux;
  const commands = commandCatalogs.get(connectionId);
  return commands ? { ...aux, commands } : aux;
}
// Once per connected server: its command and model lists (GET /catalog), so the / menu and the start page's model
// menu work before any message is sent. A session's own lists replace them (the aux handler).
const commandFetches = new Map<string, number>();
const COMMAND_FETCH_RETRY_MS = 60_000;
function refreshCatalog(connectionId: string) {
  if (commandCatalogs.has(connectionId) && modelCatalogs.has(connectionId)) return;
  const last = commandFetches.get(connectionId);
  if (last !== undefined && (last === 0 || Date.now() - last < COMMAND_FETCH_RETRY_MS)) return;
  const endpoint = remote.readyEndpoint(connectionId);
  if (!endpoint) return;
  commandFetches.set(connectionId, 0);
  void fetchCatalog(endpoint.getUrl(), endpoint.token).then(({ commands: list, models }) => {
    const newModels = models.length > 0 && !modelCatalogs.has(connectionId);
    // Only the list matters on the start page; a session reports its own model and effort.
    if (newModels) modelCatalogs.set(connectionId, { model: "", effort: null, models, canSwitch: false });
    const newCommands = list.length > 0 && !commandCatalogs.has(connectionId);
    if (newCommands) commandCatalogs.set(connectionId, list);
    if (!view.meta && selectedId === connectionId && (newModels || newCommands)) { view.aux = startPageAux(); pushView(); return; }
    if (!newCommands) return;
    const shown = current ? sessionConnections.get(current)?.id : view.meta?.connectionId;
    if (view.aux && shown === connectionId && !view.aux.commands?.length) {
      view.aux = withCommands(view.aux, connectionId);
      if (current) emit({ type: "aux", aux: view.aux }); else pushView();
    }
  }).finally(() => commandFetches.set(connectionId, Date.now()));
}
function resetView() {
  cancelAutoResume();
  lastSession.update(null);
  touch(current); // issue #72 B: the one being left counts as just used, as in show()
  current = null;
  view = { meta: null, items: [], status: "idle", live: false, aux: startPageAux() };
  pushView();
}
let blockerId: number | null = null;
let mobile: MobileController | undefined;
let remote: RemoteManager;
let updates: UpdateController | undefined;
// Issue #20: a draft follows its session when a new session's ID becomes the server's.
const draftIds = new WeakMap<LiveSession, string>();
function followDraft(session: LiveSession) {
  const before = draftIds.get(session);
  if (before !== undefined && before !== session.meta.id) {
    space(session.meta.connectionId).drafts.rename(before, session.meta.id);
    if (session === current) lastSession.update(session.meta, true);
  }
  draftIds.set(session, session.meta.id);
}
/** The draft key for an ID the window knows: a live session's current ID (matching its old or local ID too). */
function draftKey(id: string, owner = selectedId): string {
  const running = inSpace(owner).find((s) => s.meta.id === id || s.meta.localId === id || draftIds.get(s) === id);
  return running ? running.meta.id : id;
}
const sessionConnections = new WeakMap<LiveSession, { id: string; kind: Connection["kind"]; hostUse?: HostUse; url: string; getUrl: () => string }>();
let openingInteractive = false;

const emit = (e: MainEvent) => win?.webContents.send("heyclaude:event", e);
const pushView = () => emit({ type: "view", view });

function sessionsFor(owner: string, connections?: Connection[]): SessionMeta[] {
  if (!owner) return [];
  const byId = new Map(space(owner).transcripts.list(connections).map((m) => [m.id, m]));
  for (const s of inSpace(owner)) {
    if (s.status === "connecting" && !s.items.some(i => i.kind === "user")) continue;
    byId.set(s.meta.id, { ...s.meta, online: s.status === "ready" || s.status === "busy", background: s.hasBackgroundWork, queueAhead: s.queueAhead, running: s.status === "busy", needsInput: s.awaitingUser });
  }
  for (const [id, meta] of byId) if (unread.has(id)) byId.set(id, { ...meta, unread: true });
  return [...byId.values()].sort((a, b) => Number(!!b.needsInput) - Number(!!a.needsInput) || b.updatedAt - a.updatedAt);
}
function listSessions() { return selectedId ? sessionsFor(selectedId, store.getSettings().connections) : []; }
/**
 * Issue #84: new conversations sent from the start page that are not sessions yet: connecting, or failed after the
 * user had moved on (their message is kept here, in memory, until they open the entry or discard it).
 */
interface PendingStart { key: string; connectionId: string; workspace: string; first: FirstMessage; title: string; at: number; error?: string }
const pendingStarts = new Map<string, PendingStart>();
let startCounter = 0;
function startPlaceholders(owner: string): SessionMeta[] {
  return [...pendingStarts.values()].filter(p => p.connectionId === owner).map(p => ({
    id: p.key, title: p.title, workspace: p.workspace, model: p.first.model, createdAt: p.at, updatedAt: p.at, connectionId: p.connectionId,
    ...(p.error === undefined ? { starting: true } : { startError: p.error }),
  }));
}
/** The sidebar's list: the server's conversations and the new ones still starting there. */
function sidebarSessions() { return selectedId ? [...listSessions(), ...startPlaceholders(selectedId)] : []; }
/**
 * 自动归档：每台服务器里超过 14 天没交互的保存会话收进“已归档”。在线的、打开着的、置顶的、启动时会自动接上的都不动。
 * 只改元数据，记录和工作区都保留。
 */
function autoArchiveSweep(now = Date.now()) {
  if (store.getSettings().autoArchive === false) return;
  let any = false;
  for (const owner of schedulers.keys()) {
    const busy = new Set<string>();
    for (const s of live) if (s.meta.connectionId === owner) { busy.add(s.meta.id); if (s.meta.localId) busy.add(s.meta.localId); }
    if (view.meta && !view.archive) busy.add(view.meta.id);
    if (autoResume) busy.add(autoResume.saved.meta.id);
    if (lastSession?.value?.connectionId === owner) busy.add(lastSession.value.sessionId);
    const pinned = new Set(store.pinnedSessions(owner));
    const records = space(owner).transcripts;
    for (const meta of records.list()) {
      if (!autoArchiveDue(meta, { now, pinned, busy })) continue;
      try { if (records.setArchived(meta.id, true, now)) any = true; } catch { /* removed in between */ }
    }
  }
  if (any) pushSessions();
}
function activity() {
  return [...schedulers.keys()].flatMap(id => {
    const pending = inSpace(id).filter(s => s.awaitingUser || s.hasPendingWork || ["busy", "connecting", "reconnecting"].includes(s.status));
    return pending.length ? [{ id, count: pending.length, waiting: pending.filter(s => s.awaitingUser).length }] : [];
  });
}
function pushSessions() {
  plugins?.sessionsChanged();
  mobile?.gateway?.sessionsChanged();
  const sessions = sidebarSessions();
  emit({ type: "sessions", sessions, activity: activity() });
  // Issue #20: only conversations waiting for the user count on the Dock icon.
  app.dock?.setBadge(dockBadge([...live].filter((s) => s.awaitingUser).length));
}

function handleChatLink(raw: string) {
  const url = URL.parse(raw);
  if (!url || !["https:", "http:"].includes(url.protocol)) return;
  if (isClaudeUrl(url)) {
    void clipboard.writeText(raw).then(
      () => emit({ type: "link_notice", message: "已复制链接；Claude 相关页面不在本机打开" }),
      () => emit({ type: "link_notice", message: "复制失败，请手动复制链接" }),
    );
    return;
  }
  void shell.openExternal(raw);
}

/**
 * 外观 (settings): Electron's themeSource drives prefers-color-scheme in the pages (the stylesheet, code highlighting,
 * diagrams, the terminal) and the native controls, so one switch covers them all. Absent or "system": follow the OS.
 */
function applyTheme(theme: unknown) {
  nativeTheme.themeSource = theme === "light" || theme === "dark" ? theme : "system";
}

let lastRendererLoss = 0;
function createWindow() {
  applyTheme(store.getSettings().theme);
  win = new BrowserWindow({
    width: 1180, height: 820, minWidth: 760, minHeight: 520,
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 14, y: 14 } } : { autoHideMenuBar: true }),
    // Before the page paints: no white flash in dark mode (the stylesheet's dark panel colour).
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#191919" : "#f7f6f3",
    show: !testing, focusable: !testing, // automation must not activate the window, even after a click
    webPreferences: {
      preload: path.join(here, "../preload/index.cjs"),
      ...pluginWindowPreferences(),
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
      // File preview: Chromium's built-in PDF viewer (PDFium; PDF JavaScript stays off). No other plugin exists.
      plugins: true,
    },
  });
  // Both new windows and same-window navigation use the same external-link policy.
  win.webContents.setWindowOpenHandler(({ url }) => {
    handleChatLink(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (url !== win?.webContents.getURL()) { e.preventDefault(); handleChatLink(url); }
  });
  // File preview: a link in a previewed HTML page or PDF never loads a web page or a local file inside the app.
  win.webContents.on("will-frame-navigate", (e) => {
    if (!e.isMainFrame && !subframeMayNavigate(e.url)) e.preventDefault();
  });
  const loaded = process.env.ELECTRON_RENDERER_URL ? win.loadURL(process.env.ELECTRON_RENDERER_URL)
    : win.loadFile(path.join(here, "../renderer/index.html"));
  if (testing) win.showInactive();
  // Issue #20: drafts reach the disk before the window goes away or is hidden.
  win.on("hide", () => flushDrafts());
  win.on("close", () => flushDrafts());
  win.on("closed", () => { if (plugins && (testing || process.platform !== "darwin")) app.quit(); win = null; takeStateWarnings(); flushDrafts(); });
  // Issue #72 D: a renderer that crashed (or was killed) comes back on the start page, so a conversation that brings
  // it down is not reopened by automatic resume at every launch. Reloaded at most once per 30 seconds.
  win.webContents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit") return;
    console.error(`heyClaude: the window's renderer stopped (${details.reason})`);
    cancelAutoResume();
    lastSession.update(null);
    touch(current);
    current = null;
    view = { meta: null, items: [], status: "idle", live: false, aux: startPageAux() };
    const now = Date.now();
    if (now - lastRendererLoss > 30_000 && win && !win.isDestroyed()) win.webContents.reload();
    lastRendererLoss = now;
  });
  return loaded;
}

// Only the app's own page may call the bridge.
function guard(e: IpcMainInvokeEvent) {
  if (!win || e.sender !== win.webContents) throw new Error("unexpected sender");
}
function handle<A extends unknown[], R>(channel: string, fn: (...args: A) => R | Promise<R>) {
  ipcMain.handle(channel, (e, ...args) => { guard(e); return fn(...(args as A)); });
}

function show(session: LiveSession) {
  if (session.meta.connectionId !== selectedId) return;
  lastSession.update(session.meta, true);
  // The one being left counts as just used: its 5 idle minutes start now, not from its last event.
  touch(current); touch(session);
  if (unread.delete(session.meta.id)) queueMicrotask(pushSessions);
  current = session;
  view = { meta: { ...session.meta }, items: session.items, status: session.status, live: true, aux: withCommands(session.aux(), sessionConnections.get(session)?.id) };
  pushView();
}

function checkOrigin(origin?: string) {
  if (view.archive || (origin !== undefined && origin !== selectedId)) throw new Error("会话不属于当前服务器");
}

function savedBinding(saved: SavedSession) {
  return resolveSessionConnection(store.getSettings().connections!, saved.connectionId ?? saved.meta.connectionId, saved.resume?.serverUrl, saved.meta.connectionName);
}

function savedProfile(saved: SavedSession, owner = selectedId) {
  const binding = savedBinding(saved);
  if (!binding.profile || binding.profile.id !== owner) throw new Error(binding.error ?? "会话不属于当前服务器");
  return binding.profile;
}

async function canResume(saved: SavedSession, signal?: AbortSignal, owner = selectedId): Promise<boolean> {
  if (!saved.resume) return false;
  if (saved.resume.sessionId !== saved.meta.id) throw new Error("本机记录与恢复凭据的会话编号不符");
  validateWorkspace(saved.meta.workspace);
  const profile = savedProfile(saved, owner);
  const connection = await prepareConnection(profile);
  signal?.throwIfAborted();
  checkConfiguredProfile(profile);
  if (saved.resume.serverUrl !== connection.identity) throw new Error("原服务器标识已更改，只能查看历史记录。");
  return (await queryTranscriptInfo({ serverUrl: connection.getUrl, token: connection.token, signal }, saved.resume)).available;
}

const startingHosts = new Set<HostUse>();
const effectiveHostKey = async (host: string) => sshHostKey(host, await readSshConfig());
function checkHostUse(profile: SshConnection, hostKey: string) {
  const active = [...startingHosts];
  for (const session of live) {
    const use = sessionConnections.get(session)?.hostUse;
    if (use) active.push(use);
  }
  const conflict = conflictingHostUse({ profile, hostKey }, active);
  if (conflict) throw new Error(`「${conflict.profile.name}」在同一 SSH 主机上有活动会话。它与「${profile.name}」共用 ~/.heyclaude/，运行配置不同，请先结束原连接的会话再切换。`);
}

class MemoryLow extends Error {
  constructor(readonly numbers: NonNullable<SessionView["memoryLow"]>) { super("服务器内存不足"); }
}
const retries = new WeakMap<SessionView, () => Promise<unknown>>();
function memoryCard(error: MemoryLow, retry: () => Promise<unknown>) {
  view.memoryLow = error.numbers;
  retries.set(view, retry);
  pushView();
}
function handshakeError(session: LiveSession) {
  return session.memoryLow ? new MemoryLow(session.memoryLow) : new Error(session.connectionFailure?.message ?? "未能建立会话，请重试");
}

async function interactiveRequest<T>(action: () => Promise<T>): Promise<T> {
  const pending = autoResume;
  const previousView = view;
  cancelAutoResume();
  if (openingInteractive) throw new Error("正在准备会话，请稍候");
  openingInteractive = true;
  try { return await action(); }
  catch (error) {
    if (error instanceof MemoryLow && view === previousView) memoryCard(error, () => interactiveRequest(action));
    else if (pending && view === previousView && !pending.available) showSaved(pending.saved);
    throw error;
  } finally { openingInteractive = false; }
}

function connectionById(id: string): Connection {
  const connection = store.getSettings().connections?.find((c) => c.id === id);
  if (!connection) throw new Error("找不到这台服务器，请先保存设置");
  return connection;
}

function sshConnection(id: string): SshConnection {
  const connection = connectionById(id);
  if (connection.kind !== "ssh") throw new Error("只有 SSH 服务器支持此操作");
  return connection;
}

// Settings can be edited while a slow deployment or login check is in flight.
function checkConfiguredProfile(profile: Connection, profiles = store.getSettings().connections!) {
  const latest = profiles.find(c => c.id === profile.id);
  if (!latest) throw new Error(`「${profile.name}」所在服务器已删除`);
  if (connectionIdentity(latest) !== connectionIdentity(profile)) throw new Error(`「${profile.name}」的主机、端口或服务器地址已更改，请重新打开。`);
  if (latest.apiBaseUrl !== profile.apiBaseUrl || (latest.kind === "ssh" && profile.kind === "ssh" && envContent(latest) !== envContent(profile))) {
    throw new Error(`「${profile.name}」的连接配置已更改，请重试。`);
  }
}

async function prepareConnection(profile: Connection, hostKey?: string) {
  // Claude login over SSH sends neither a key nor a token: do not open the keychain for it.
  if (profile.kind === "direct" && !testLoopback(profile)) throw new Error("直接地址连接已停用");
  const secrets = store.needsSecrets(profile) ? store.secrets(profile.id) : {};
  if (profile.kind === "ssh") return { profile, secrets, ...await remote.connectWithAuth(profile, hostKey) };
  if (!secrets.token) throw new Error("测试服务器尚未配置凭据");
  return { profile, secrets, token: secrets.token, identity: profile.serverUrl, getUrl: () => profile.serverUrl };
}

function showSaved(saved: SavedSession, autoResuming = false, resumeOnSend = false) {
  lastSession.update(saved.meta);
  touch(current); // issue #72 B: the one being left counts as just used, as in show()
  current = null;
  if (unread.delete(saved.meta.id)) queueMicrotask(pushSessions);
  const binding = savedBinding(saved);
  const savedView: SessionView = { meta: sessionConnectionMeta(saved.meta, binding), items: saved.items, status: "closed", live: false, aux: withCommands({ tasks: restoredTasks(saved.tasks), todos: restoredTodos(saved.todos) }, binding.profile?.id) };
  view = savedView;
  if (autoResuming || resumeOnSend || quitting) {
    savedView.resumeOnSend = resumeOnSend;
    savedView.autoResuming = autoResuming;
    pushView();
    return;
  }
  try {
    if (binding.error || binding.profile?.id !== selectedId) throw new Error(binding.error ?? "会话不属于当前服务器");
    validateWorkspace(saved.meta.workspace);
  }
  catch (e: any) {
    savedView.items = [...saved.items, { kind: "notice", id: `history-${saved.meta.id}`, message: binding.error ?? `这个会话只能查看历史记录，不能继续运行：${String(e?.message ?? e)}` }];
    pushView();
    return;
  }
  pushView();
  void canResume(saved).then((available) => {
    if (view !== savedView) return;
    view.resumeAvailable = available;
    pushView();
  }).catch((error: Error) => {
    if (view !== savedView) return;
    view.items = [...saved.items, { kind: "notice", id: `resume-${saved.meta.id}`, message: `暂时无法继续会话：${error.message}` }];
    pushView();
  });
}

/** notify_user from the agent: limited per session (NotificationLimiter), shown even for the conversation on screen. */
function notifyRequested(title: string, body: string, session: LiveSession) {
  if (testing) {
    recordNotification(space(session.meta.connectionId).paths.notifications, { title, body, sessionId: session.meta.id });
    return;
  }
  if (!Notification.isSupported()) throw new Error("当前系统不支持通知");
  showNotification({ category: "done", title, body, sessionId: session.meta.id, connectionId: session.meta.connectionId }, true);
}

/** Clicking any notification only brings its conversation forward; it never approves or answers anything. */
async function openFromNotification(sessionId?: string, owner?: string) {
  if (!owner) return;
  cancelAutoResume();
  if (!win) await createWindow();
  if (!win) return;
  if (!testing) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
  if (!schedulers.has(owner)) {
    if (sessionId && archiveIds().includes(owner)) showArchive(owner, sessionId);
    return;
  }
  if (owner !== selectedId) applySettings({ selectedConnectionId: owner });
  if (!sessionId) return;
  const running = inSpace(owner).find(s => s.meta.id === sessionId);
  if (running) show(running);
  else {
    const saved = space(owner).transcripts.load(sessionId);
    if (saved) openSaved(saved);
  }
}

// Issue #20: the app's own notifications, one switch per kind in the settings; the object is kept until it is done.
// The app plays its own sound (SoundCue below), so its notifications are silent: one sound, and none when 提示音 is off.
const notifications = new NotificationCenter({
  create: (options) => new Notification({ ...options, silent: true }),
  prefs: () => store.getSettings().notifications,
  watching: (sessionId, owner) => owner === selectedId && !!sessionId && view.meta?.id === sessionId && !!win?.isVisible() && !!win?.isFocused(),
  onClick: (sessionId, owner) => { void openFromNotification(sessionId, owner); },
  supported: () => Notification.isSupported(),
  // Tests record the kind and title only (no message text) and never show anything.
  record: testing ? (notice) => {
    const file = space(notice.connectionId).paths.appNotifications;
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify({ category: notice.category, title: notice.title, sessionId: notice.sessionId, at: Date.now() }) + "\n", { mode: 0o600 });
  } : undefined,
});
const requestedNotifications = new NotificationCenter({
  create: (options) => new Notification(options), prefs: () => undefined, watching: () => false,
  onClick: (sessionId, owner) => { void openFromNotification(sessionId, owner); },
});
function playSound(kind: SoundKind) {
  if (process.platform !== "darwin") { shell.beep(); return; }
  execFile("/usr/bin/afplay", [MAC_SOUNDS[kind]], { timeout: 10_000 }, (error) => { if (error && !error.killed) shell.beep(); });
}
// 完成和需要你输入时的提示音, also for the conversation on screen. Tests never play anything.
const sounds = new SoundCue({ prefs: () => store.getSettings().notifications, play: (kind) => { if (!testing) playSound(kind); } });
function showNotification(notice: AppNotice, requested = false) {
  if (!requested) sounds.cue(notice.category);
  try { (requested ? requestedNotifications : notifications).show(notice); }
  catch (error) { if (requested) throw error; console.error("未能显示系统通知"); }
}
function notify(category: AppNotice["category"], title: string, body: string, session?: LiveSession, owner = session?.meta.connectionId) {
  showNotification({ category, title, body, connectionId: owner, sessionId: session?.meta.id });
}

function raiseMainWindow() {
  if (!appReady || quitting) return; // before startup finishes, the startup itself opens the window
  if (!win) { void createWindow(); return; }
  if (win.isMinimized()) win.restore();
  if (process.platform === "darwin") app.focus({ steal: true }); // the user asked for this window by launching again
  win.show(); win.focus();
}

function updatePowerBlock() {
  const busyTask = [...live].some(s => sessionKeepsAwake(s, completedRuns.has(s)));
  const want = busyTask || [...schedulers.values()].some(s => s.hasStarting || (s.prefs.keepAwake && s.hasEnabled()));
  if (want && blockerId === null) blockerId = powerSaveBlocker.start("prevent-app-suspension");
  if (!want && blockerId !== null) { powerSaveBlocker.stop(blockerId); blockerId = null; }
}

function validateWorkspace(workspace: string, settings = store.getSettings()): void {
  if (typeof workspace !== "string" || !existsSync(workspace) || !statSync(workspace).isDirectory()) throw new Error(`工作目录不存在：${workspace}`);
  assertWorkspaceAllowed(workspace, {
    userData: app.getPath("userData"), allowBroadWorkspace: settings.allowBroadWorkspace === true,
    allowHint: "在设置中打开‘允许把家目录或更大的目录当工作区’",
  });
}

const peers = new PeerDirectory({
  live: owner => inSpace(owner),
  records: owner => sessionsFor(owner, store.getSettings().connections),
  open: (owner, workspace, peerOptions, signal) => openInteractive(workspace, connectionById(owner), { peerOptions, signal }),
  quitting: () => quitting,
});

interface OpenOptions { peerOptions?: PeerSession["peerStartOptions"]; signal?: AbortSignal; holdResumeSave?: boolean; first?: FirstMessage; onHandshake?: () => void; task?: ScheduledTask; resume?: SavedSession; fork?: SessionConfig["fork"]; attempt?: AutoResume }

async function openSession(workspace: string, profile: Connection, options: OpenOptions = {}): Promise<LiveSession> {
  await commandEnvironmentReady();
  options.signal?.throwIfAborted();
  validateWorkspace(workspace);
  const hostUse = profile.kind === "ssh" ? { profile, hostKey: await effectiveHostKey(profile.host) } : undefined;
  options.signal?.throwIfAborted();
  options.attempt?.controller.signal.throwIfAborted();
  if (hostUse) {
    checkHostUse(hostUse.profile, hostUse.hostKey);
    startingHosts.add(hostUse);
  }
  try {
    return await createSession(workspace, profile, options, hostUse);
  } finally { if (hostUse) startingHosts.delete(hostUse); }
}

async function openInteractive(workspace: string, profile: Connection, options: OpenOptions) {
  let onHandshake: (() => void) | undefined;
  const handshake = new Promise<void>(resolve => { onHandshake = resolve; });
  const session = await openSession(workspace, profile, { ...options, onHandshake });
  if (session.status === "connecting" && !options.signal?.aborted) {
    options.signal?.addEventListener("abort", onHandshake!, { once: true });
    try { await handshake; } finally { options.signal?.removeEventListener("abort", onHandshake!); }
  }
  if (options.signal?.aborted) { await session.close(); options.signal.throwIfAborted(); }
  if (session.status !== "ready" && !(options.resume && session.status === "busy")) {
    await session.close();
    throw handshakeError(session);
  }
  return session;
}

async function createSession(workspace: string, profile: Connection, { task, resume, fork, attempt, first, peerOptions, onHandshake, holdResumeSave, signal }: OpenOptions, hostUse?: HostUse) {
  const s = store.getSettings();
  checkConfiguredProfile(profile, s.connections);
  const connection = await prepareConnection(profile, hostUse?.hostKey);
  attempt?.controller.signal.throwIfAborted();
  signal?.throwIfAborted();
  const sec = connection.secrets;
  const local = space(profile.id);
  const scheduler = schedulers.get(profile.id)!;
  if (profile.authMode === "api-key" && !sec.apiKey) throw new Error("还没有设置 API key，请先在设置里填写");
  if ("authStatus" in connection && connection.authStatus !== "logged-in") throw new Error(AUTH_MESSAGE[connection.authStatus]);
  attempt?.controller.signal.throwIfAborted();
  checkConfiguredProfile(profile);
  if (resume?.resume?.serverUrl !== undefined && resume.resume.serverUrl !== connection.identity) throw new Error("会话记录不属于当前服务器");
  if (fork && fork.serverUrl !== connection.identity) throw new Error("原会话不在当前服务器上，不能分叉");
  let awayDenials = 0;
  let finished = false;
  let taskStarted = false;
  let taskQueued = false;
  // Issue #68: ending a run that cannot end by itself closes its session: that stops its background work, gives the
  // server's CLI back and lets the computer sleep. The record stays and can be opened and continued.
  const guard = task && new TaskRunGuard({ get status() { return session.status; }, get needsInput() { return session.needsInput; }, aux: () => session.aux() }, {
    lingerMs: TASK_LINGER_MS, reconnectMs: TASK_RECONNECT_MS,
    end: (status, note) => {
      if (finished) return;
      finished = true;
      completedRuns.add(session);
      scheduler.report(task.id, status, note, session.meta.id);
      notify("scheduled", `定时任务「${task.title}」${status === "success" ? "完成了" : "没有完成"}`, note, session);
      void session.close();
      updatePowerBlock();
    },
  });
  const session: LiveSession = new LiveSession(
    {
      promptSuggestions: () => store.getSettings().promptSuggestions === true,
      localUi: () => { const now = store.getSettings(); return { enabled: now.localUi === true, autoVerify: now.localUiAutoVerify !== false }; },
      serverUrl: connection.getUrl, serverIdentity: connection.identity, connectionId: profile.id, connectionName: profile.name, authMode: profile.authMode,
      token: connection.token, apiKey: profile.authMode === "api-key" ? sec.apiKey ?? "" : "", model: peerOptions?.model ?? first?.model ?? s.model, effort: peerOptions ? peerOptions.effort : first?.effort ?? s.effort ?? DEFAULT_EFFORT,
      mode: task?.mode ?? peerOptions?.mode ?? first?.mode ?? s.mode,
      // Issue #64: a session started in plan mode returns to the settings' mode once the plan is approved, never Auto.
      // A continued session uses its own saved mode instead (see LiveSession).
      planReturnMode: s.mode === "plan" ? undefined : s.mode,
      userData: app.getPath("userData"), processes: local.processes, installId: installId(),
      localSkills,
      resume,
      fork,
      task: task && { id: task.id, title: task.title, prompt: task.prompt, awayTimeoutMs: AWAY_TIMEOUT_MS,
        awayAction: task.awayAction === "deny" ? "deny" : "wait" },
    },
    workspace,
    {
      promptSuggestion: text => {
        mobile?.gateway?.event(session.meta.localId!, { type: "session.prompt_suggestion", key: session.meta.localId!, text });
        if (current === session) emit({ type: "prompt_suggestion", text, localId: session.meta.localId! });
      },
      item: (item) => {
        touch(session);
        mobile?.gateway?.event(session.meta.localId!, { type: "session.item", key: session.meta.localId!, item });
        if (current === session) emit({ type: "item", item });
        if (item.kind === "tool" && item.status === "denied" && item.reason?.startsWith("无人确认")) awayDenials++;
      },
      status: (status) => {
        touch(session);
        if (task && !finished && !taskStarted && status === "busy") {
          taskStarted = true;
          scheduler.report(task.id, "running", undefined, session.meta.id, session.aux().turnStartedAt);
        }
        guard?.status(status);
        if (status !== "connecting") onHandshake?.();
        if (status === "ready" || status === "busy") {
          holdResumeSave = false;
          if (resume && mobile?.gateway?.watching(resume.meta.id))
            mobile.gateway.event(resume.meta.id, { type: "session.snapshot", snapshot: liveSnapshot(session) });
        }
        attempt?.statusChanged?.();
        mobile?.gateway?.event(session.meta.localId!, { type: "session.status", key: session.meta.localId!, status, meta: session.meta, live: status !== "closed" });
        if (current === session) {
          view.status = status; view.meta = { ...session.meta }; view.live = status !== "closed";
          // Issue #19: the window already has every row from item events; resending the whole transcript at each
          // turn's start and end re-rendered all of it. Closing still sends it (close() adds a row without an event).
          if (status === "closed") pushView();
          else emit({ type: "status", status, meta: view.meta, live: view.live });
        }
        followDraft(session);
        if (status === "closed") {
          live.delete(session);
          // close() 在状态回调之后同步结清待办并写盘，等它完成再发送最终记录。
          const key = session.meta.localId!;
          if (mobile?.gateway?.watching(key)) queueMicrotask(() => {
            const saved = local.transcripts.load(session.meta.id);
            const snapshot = saved ? savedSnapshot(profile.id, saved) : {
              ...liveSnapshot(session), key: session.meta.id, live: false, resumable: false, notResumableReason: "没有可继续的保存记录",
            };
            mobile?.gateway?.closed(key, snapshot);
          });
          if (session.releasingForQueue) {
            releasing.set(session.meta.localId!, session.releasingForQueue);
            void session.releasingForQueue.finally(() => releasing.delete(session.meta.localId!));
          }
          if (task && !finished) {
            scheduler.report(task.id, "error", session.connectionFailure?.message ?? "连接断开", session.meta.id);
            if (session.memoryLow && selectedId === profile.id) memoryCard(new MemoryLow(session.memoryLow), () => scheduler.runNow(task.id));
          }
        }
        if (profile.kind === "direct") publishDirectState(profile.id, status === "closed" && !!session.connectionFailure);
        updatePowerBlock(); pushSessions();
      },
      saved: (snapshot) => {
        if (holdResumeSave) return;
        if (attempt && (autoResume === attempt || attempt.controller.signal.aborted)) return;
        // Always refresh the views; a failed write is then reported by saveFailed and the session carries on.
        followDraft(session);
        // Claude Code's generated title (session.ts onAiTitle) also reaches the open conversation's header.
        if (current === session && view.meta && view.meta.title !== snapshot.meta.title) { view.meta = { ...view.meta, title: snapshot.meta.title }; pushView(); }
        try { local.transcripts.save(snapshot); }
        finally {
          if (current === session && session.status === "closed") {
            showSaved(snapshot, false, !!session.releasingForQueue);
            if (session.memoryLow) memoryCard(new MemoryLow(session.memoryLow), async () => openSaved(snapshot));
          }
          pushSessions();
        }
      },
      // The model and effort the user switched to become the ones new conversations start with.
      modelChosen: (choice) => { try { store.saveSettings({ model: choice.model ?? "", effort: concreteEffort(choice.effort) }); emit({ type: "settings", settings: store.getSettings() }); } catch { /* the next pick tries again */ } },
      saveFailed: (error) => reportStateWarning(`session-save:${session.meta.localId}`,
        `有一个会话的记录没能保存到磁盘（${(error as NodeJS.ErrnoException)?.code ?? "未知错误"}）。会话仍在继续，这段内容可能不在历史记录里；请检查磁盘空间和应用数据目录的权限。`),
      subscription: usage => {
        const configured = store.getSettings().connections?.find(c => c.id === profile.id);
        if (configured?.authMode !== "claude-login" || connectionIdentity(configured) !== connectionIdentity(profile)) return;
        if (usage) quotaCache.set(profile.id, usage);
        else quotaCache.delete(profile.id);
        if (!view.meta && selectedId === profile.id) { view.aux = startPageAux(); pushView(); }
      },
      aux: (aux) => {
        touch(session);
        if (task && !finished && !taskStarted && !taskQueued && aux.queueAhead !== undefined) {
          taskQueued = true;
          scheduler.report(task.id, "queued", undefined, session.meta.id);
        }
        if (aux.model?.models?.length) modelCatalogs.set(profile.id, aux.model);
        if (aux.commands?.length) commandCatalogs.set(profile.id, aux.commands);
        if (aux.localSkills) skillServers.add(profile.id);
        mobile?.gateway?.event(session.meta.localId!, { type: "session.aux", key: session.meta.localId!, aux: withCommands(aux, profile.id) });
        if (current === session) { view.aux = withCommands(aux, profile.id); emit({ type: "aux", aux: view.aux }); }
        updatePowerBlock(); pushSessions();
      },
      paused: () => notify(task ? "scheduled" : "done", task ? `定时任务「${task.title}」暂停了跨对话消息` : "heyClaude 暂停了跨对话消息", "连续被其他对话的消息叫醒了很多次，等你回复", session),
      reconnected: () => { if (current === session) emit({ type: "connection_restored" }); },
      attention: (needs, reason, kind) => {
        touch(session);
        if (task && !finished && session.status !== "closed") scheduler.report(task.id, needs ? "needs_input" : "running", undefined, session.meta.id);
        const question = kind === "question";
        if (needs) notify(question ? "question" : "approval", task ? `定时任务「${task.title}」${question ? "在等你回答" : "需要你确认"}` : question ? "heyClaude 在等你回答" : "heyClaude 需要你确认", reason ?? "有一步操作在等你批准", session);
        updatePowerBlock(); pushSessions();
      },
      queueCancelled: (closing) => {
        // 撤回会移除整行，增量 item 帧只能新增或替换，所以给所有关注者重新发快照。
        if (!closing && mobile?.gateway?.watching(session.meta.localId!))
          mobile.gateway.event(session.meta.localId!, { type: "session.snapshot", snapshot: liveSnapshot(session) });
        // Issue #72 B: a message that was still waiting for a slot when the session closed (the app quits, the server
        // ended it) never went out: its text goes back to this conversation's draft, as the 取消 button does.
        if (closing?.text && !task) {
          try { local.drafts.set(session.meta.id, [closing.text, local.drafts.get(session.meta.id)].filter(Boolean).join("\n")); }
          catch { /* the draft store reports its own write failures */ }
        }
        if (current === session) { view.meta = { ...session.meta }; pushView(); }
        if (task && !finished && !session.hasPendingWork) {
          finished = true;
          guard?.stop();
          completedRuns.add(session);
          // A run that never started because the app quit is not used up: a one-off task runs at the next launch.
          if (closing && quitting) scheduler.notStarted(task.id, "应用退出时还未开始", session.meta.id);
          else scheduler.report(task.id, "skipped", closing ? "会话关闭时还未开始" : "已取消本次运行", session.meta.id);
          updatePowerBlock();
        }
      },
      turnEnd: (subtype) => {
        plugins?.sessionsChanged();
        if (current !== session && !session.awaitingUser) { unread.add(session.meta.id); pushSessions(); }
        if (!task) {
          // Issue #20: an ordinary conversation that finished or failed while you were elsewhere.
          const notice = turnEndNotice(subtype, { id: session.meta.id, title: session.meta.title, hasPendingWork: session.hasPendingWork, needsInput: session.awaitingUser });
          if (notice) showNotification({ ...notice, connectionId: profile.id });
          return;
        }
        if (finished) return;
        guard?.turnEnded(subtype, session.hasPendingWork);
        if (session.hasPendingWork) { scheduler.report(task.id, "running", "在等后台任务或预约的唤醒", session.meta.id); return; }
        finished = true;
        completedRuns.add(session);
        updatePowerBlock();
        const ok = subtype === "success";
        const note = awayDenials ? `有 ${awayDenials} 步等你确认，超时未批准，已跳过` : undefined;
        scheduler.report(task.id, ok ? "success" : "error", note, session.meta.id);
        notify("scheduled", `定时任务「${task.title}」${ok ? "完成了" : "没有完成"}`, note ?? "点这里查看结果", session);
      },
    },
    undefined,
    { scheduler, runQueue, peers, ...pluginSessionServices(), notify: ({ title, body }) => notifyRequested(title, body, session),
      credentialReminder: (identity, expiresAt) => local.reminders.check(identity, expiresAt), log: local.log,
      // Issue #72 E: undoing a file Claude created moves it to the Trash.
      trash: (absolutePath) => shell.trashItem(absolutePath),
      // Local UI: a preview browser window per conversation, and the capture of one native window.
      preview: uiPreviews.create, windowCapture: testCapture ?? captureWindow },
  );
  sessionConnections.set(session, { id: profile.id, kind: profile.kind, hostUse, url: connection.getUrl(), getUrl: connection.getUrl });
  if (guard) runGuards.set(session, guard);
  if (attempt) attempt.session = session;
  draftIds.set(session, session.meta.id);
  live.add(session);
  touch(session);
  if (profile.kind === "direct") publishDirectState(profile.id);
  updatePowerBlock();
  return session;
}

const directStates = new Map<string, RemoteState>();
function publishDirectState(id: string, failed = false) {
  const statuses = [...live].filter(s => sessionConnections.get(s)?.id === id).map(s => s.status);
  const ready = statuses.some(s => s === "ready" || s === "busy");
  const step = ready ? "ready" : statuses.length ? "probe" : failed ? "error" : "idle";
  const message = { ready: "已连接", probe: "正在连接", error: "连接失败", idle: "未连接" }[step];
  if (directStates.get(id)?.step === step) return;
  const state: RemoteState = { connectionId: id, step, message };
  directStates.set(id, state);
  emit({ type: "remote_state", state });
}

function cancelAutoResume(checkAvailability = false) {
  const attempt = autoResume;
  if (!attempt) return;
  autoResume = undefined;
  startAutoResume = undefined;
  attempt.controller.abort();
  attempt.finish();
  void attempt.session?.close();
  view.autoResuming = false;
  view.resumeAvailable = attempt.available;
  if (checkAvailability && !attempt.available && !quitting) showSaved(attempt.saved);
  else pushView();
}

function openSaved(saved: SavedSession, startup = false) {
  let finish!: AutoResume["finish"];
  const done = new Promise<LiveSession>((resolve, reject) => {
    finish = session => session ? resolve(session) : reject(new Error("会话没能接上，消息没有发出，已放回输入框"));
  });
  done.catch(() => { /* only a message sent while reconnecting waits on it */ });
  const attempt: AutoResume = { saved, startup, controller: new AbortController(), done, finish };
  autoResume = attempt;
  showSaved(saved, true);
  let retries = 0;
  /** Retry a failed attempt later (resumeRetryDelay); false shows the failure now. The view keeps showing “正在接上”. */
  const retryLater = (error: unknown): boolean => {
    if (attempt.controller.signal.aborted || error instanceof MemoryLow || error instanceof MobileFailure) return false;
    const wait = resumeRetryDelay(error, ++retries, attempt.session?.connectionFailure?.reason);
    if (wait === undefined) return false;
    void attempt.session?.close();
    attempt.session = undefined; attempt.statusChanged = undefined;
    const timer = setTimeout(() => {
      if (autoResume !== attempt || attempt.controller.signal.aborted) return;
      // While the connection's health checks are reconnecting, let them: each attempt here would be an explicit
      // connect, which skips their backoff and logs in again. They gave up: show the failure.
      let state: RemoteState | undefined;
      try { const profile = savedProfile(saved); state = profile.kind === "ssh" ? remote.getState(profile.id) : undefined; }
      catch (changed) { fail(changed as Error); return; }
      if (state?.step === "error" && state.problem) {
        if (!state.problem.retryStopped && retryLater(error)) return;
        if (autoResume !== attempt) return;
        fail(new Error(state.problem.reason));
        return;
      }
      start();
    }, wait);
    timer.unref();
    return true;
  };
  const fail = (error: Error) => {
    cancelAutoResume();
    if (error instanceof MemoryLow) { memoryCard(error, async () => openSaved(saved)); return; }
    const message = startup ? resumeFailure(error) : `暂时无法继续会话：${error.message}`;
    view.items = [...saved.items, { kind: "notice", id: `auto-resume-${saved.meta.id}`, message }];
    pushView();
  };
  const start = () => {
    if (autoResume !== attempt) return;
    void serializeResume(saved.meta.id, () => resumeSaved(attempt)).catch(error => {
      if (autoResume !== attempt) return;
      if (retryLater(error)) return;
      fail(error);
    });
  };
  if (startup) startAutoResume = start;
  else start();
}

// 同一记录的检查和握手一次只让一个入口执行。其他会话不受影响。
const resumeLocks = new Map<string, Promise<unknown>>();
async function serializeResume<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const previous = resumeLocks.get(id);
  const run = previous ? previous.catch(() => {}).then(fn) : fn();
  resumeLocks.set(id, run);
  try { return await run; } finally { if (resumeLocks.get(id) === run) resumeLocks.delete(id); }
}

function latestForResume(saved: SavedSession, owner: string) {
  const latest = space(owner).transcripts.load(saved.meta.id);
  if (!saved.resume || !latest?.resume || latest.resume.sessionId !== saved.resume.sessionId
    || latest.resume.secret !== saved.resume.secret || latest.resume.serverUrl !== saved.resume.serverUrl
    || savedProfile(latest, owner).id !== owner) throw new MobileFailure("changed", "这个会话的保存记录已更改，请重新打开");
  return latest;
}
async function resumeSaved(attempt: AutoResume) {
  const { saved, controller: { signal } } = attempt;
  signal.throwIfAborted();
  const owner = selectedId;
  const id = saved.meta.id;
  const profile = savedProfile(saved);
  if (!saved.resume) throw new Error("本机没有这份会话的恢复凭据");
  const stopping = releasing.get(saved.meta.localId!);
  if (stopping) { await stopping; signal.throwIfAborted(); }
  if (!await canResume(saved, signal)) throw new Error(expiredRecord);
  signal.throwIfAborted();
  attempt.available = true;
  if (owner !== selectedId) throw new Error("当前服务器已切换");
  // Another click may have attached while the availability check was in flight.
  const attached = inSpace().find(s => s.meta.id === id);
  if (attached) { autoResume = undefined; show(attached); attempt.finish(attached); return; }
  const latest = latestForResume(saved, owner);
  if (attempt.startup && !shouldAutoResume(true, owner, lastSession.value, latest)) {
    throw new Error("这个会话的保存记录已更改，请重新打开");
  }
  const session = await openSession(latest.meta.workspace, profile, { resume: latest, attempt });
  signal.throwIfAborted();
  // Keep the transcript read-only until the server actually accepts hello.
  if (session.status === "connecting") await new Promise<void>(resolve => { attempt.statusChanged = resolve; });
  attempt.statusChanged = undefined;
  signal.throwIfAborted();
  if (testing && Number(process.env.HEYCLAUDE_TEST_RESUME_DELAY_MS) > 0) {
    await delay(Number(process.env.HEYCLAUDE_TEST_RESUME_DELAY_MS), undefined, { signal });
  }
  if (session.status !== "ready" && session.status !== "busy") {
    if (session.connectionFailure?.reason === "transcript_gone") {
      attempt.available = false;
      throw new Error(expiredRecord);
    }
    throw handshakeError(session);
  }
  autoResume = undefined;
  show(session);
  pushSessions();
  attempt.finish(session);
}

/** Images sent with the start page's first message, checked as `send` checks them (header, size, count). */
function userImageBlocks(images: unknown) {
  if (images !== undefined && !Array.isArray(images)) throw new Error("图片数据无效");
  const blocks = (images ?? []).map((bytes: unknown) => userImageFromBytes(imageBytes(bytes)));
  checkImageCount(blocks.length, blocks.reduce((total: number, block: { data: string }) => total + Buffer.byteLength(block.data, "base64"), 0));
  return blocks;
}

function startInteractive(workspace: string, connectionId: string, first?: FirstMessage) {
  return interactiveRequest(async () => {
    if (connectionId !== selectedId) throw new Error("当前服务器已切换");
    const images = first ? userImageBlocks(first.images) : [];
    if (first !== undefined && (!first || typeof first.text !== "string" || (!first.text.trim() && !images.length)
      || !["ask", "acceptEdits", "auto", "plan", "bypass"].includes(first.mode) || typeof first.model !== "string"
      || (first.model && !MODEL_ID.test(first.model)) || (first.effort !== null && !EFFORT_LEVELS.includes(first.effort)))) throw new Error("新会话参数无效");
    const origin = view;
    // Issue #84: the sidebar lists the conversation at once, titled by its first message, while it connects; the user
    // may go elsewhere meanwhile, and the message is still sent to it (or kept, when it cannot start).
    const pending: PendingStart | undefined = first && { key: `start:${++startCounter}`, connectionId, workspace, first, at: Date.now(),
      title: first.text.replace(/\s+/g, " ").trim().slice(0, 40) || "图片" };
    if (pending) { pendingStarts.set(pending.key, pending); pushSessions(); }
    const stayed = () => selectedId === connectionId && origin === view;
    let session: LiveSession;
    try { session = await openInteractive(workspace, connectionById(connectionId), { first }); }
    catch (error) {
      if (!pending || !pendingStarts.has(pending.key)) throw error;
      if (stayed()) { pendingStarts.delete(pending.key); pushSessions(); throw error; } // the start page puts the message back
      pending.error = error instanceof Error ? error.message : String(error);
      pushSessions();
      emit({ type: "link_notice", message: `新会话「${pending.title}」没能开始：${pending.error}。消息已保留，在侧栏点开它可以重试。` });
      return;
    }
    // Issue #72 D: the session already exists on the server; failing to remember the folder must not lose the message.
    // The start page's model and effort become the ones the next new conversation starts with.
    try { store.saveSettings({ lastWorkspace: workspace, ...(first ? { model: first.model, effort: concreteEffort(first.effort) } : {}) }); if (first) emit({ type: "settings", settings: store.getSettings() }); }
    catch { reportStateWarning("last-workspace", "没能记住最近使用的文件夹（设置文件写不进去）。会话照常进行；请检查磁盘空间和应用数据目录的权限。"); }
    const discarded = pending !== undefined && !pendingStarts.has(pending.key);
    if (pending) pendingStarts.delete(pending.key);
    // Discarded from the sidebar while it connected: the user does not want it any more.
    if (discarded) { await session.close(); pushSessions(); return; }
    if (first) session.sendUser(first.text.trim(), images);
    if (stayed()) show(session);
    else pushSessions(); // started in the background: the sidebar shows it working
  });
}

/** Issue #84: opening a new conversation that did not start: the start page, with its folder and message back. */
function openPendingStart(key: string): boolean {
  const pending = pendingStarts.get(key);
  if (!pending || pending.connectionId !== selectedId) return false;
  if (pending.error === undefined) {
    emit({ type: "link_notice", message: `「${pending.title}」还在连接服务器，连上后会在后台开始` });
    return true;
  }
  pendingStarts.delete(key);
  resetView();
  view.startRestore = { key, workspace: pending.workspace, text: pending.first.text, images: pending.first.images ?? [], error: pending.error };
  pushView();
  delete view.startRestore; // given once: a later view update must not put the message back again
  pushSessions();
  return true;
}

function liveSnapshot(session: LiveSession): SessionSnapshot {
  return { key: session.meta.localId!, serverId: session.meta.connectionId!, meta: { ...session.meta }, items: session.items,
    status: session.status, live: true, aux: withCommands(session.aux(), session.meta.connectionId) };
}

function savedSnapshot(serverId: string, saved: SavedSession): SessionSnapshot {
  return { key: saved.meta.id, serverId, meta: saved.meta, items: saved.items, status: "closed", live: false,
    aux: withCommands({ tasks: restoredTasks(saved.tasks), todos: restoredTodos(saved.todos) }, serverId) };
}

function mobileHost(): MobileHost {
  const findLive = (key: string) => [...live].find(s => s.meta.localId === key || s.meta.id === key);
  const owners = () => [...schedulers.keys(), ...archiveIds()];
  const missing = () => new MobileFailure("not_found", "找不到这个会话");
  function savedRecord(key: string) {
    for (const owner of owners()) {
      const records = space(owner).transcripts;
      const saved = records.load(key);
      if (saved) return { owner, saved };
      const alias = records.list().find(m => m.localId === key);
      const previous = alias && records.load(alias.id);
      if (previous) return { owner, saved: previous };
    }
    throw missing();
  }
  function recent(serverId: string) {
    const settings = store.getSettings();
    if (!settings.connections?.some(c => c.id === serverId)) throw new MobileFailure("not_found", "找不到这台服务器");
    const metas = [...space(serverId).transcripts.list(settings.connections).filter(m => m.connectionId === serverId),
      ...inSpace(serverId).map(s => s.meta)].sort((a, b) => b.updatedAt - a.updatedAt);
    const folders = [...new Set(metas.map(m => m.workspace))].slice(0, 20);
    if (settings.lastWorkspaceConnectionId === serverId && settings.lastWorkspace && !folders.includes(settings.lastWorkspace))
      return [...folders.slice(0, 19), settings.lastWorkspace];
    return folders;
  }
  return {
    desktop: { name: os.hostname(), appVersion: app.getVersion(), protocol: MOBILE_PROTOCOL },
    list() {
      const servers = (store.getSettings().connections ?? []).map(({ id, name }) => ({ id, name }));
      const sessions = servers.flatMap(({ id: serverId }) => {
        const active = new Map(inSpace(serverId).map(s => [s.meta.id, s.meta.localId!]));
        // 手机端没有“已归档”列表：归档的会话不列出，除非正在用。
        return sessionsFor(serverId).filter(meta => meta.archivedAt === undefined || meta.online || meta.needsInput)
          .map(meta => ({ ...meta, serverId, key: active.get(meta.id) ?? meta.id }));
      });
      sessions.sort((a, b) => Number(!!b.needsInput) - Number(!!a.needsInput) || b.updatedAt - a.updatedAt);
      return { servers, sessions };
    },
    live(key) {
      const session = findLive(key);
      if (session) return session;
      savedRecord(key);
      throw new MobileFailure("not_live", "这个会话不在线，先继续它");
    },
    open(key) {
      const session = findLive(key);
      let snapshot;
      if (session) { touch(session); snapshot = liveSnapshot(session); }
      else { const { owner, saved } = savedRecord(key); snapshot = savedSnapshot(owner, saved); }
      if (unread.delete(snapshot.meta.id)) pushSessions();
      return snapshot;
    },
    async availability(snapshot, signal) {
      const { serverId, key } = snapshot;
      const saved = space(serverId).transcripts.load(key);
      if (!saved) throw missing();
      let reason;
      if (!savedBinding(saved).profile) reason = "原服务器已删除或配置已更改，只能查看历史记录";
      else if (!saved.resume) reason = "本机没有这份会话的恢复凭据";
      else {
        try { validateWorkspace(saved.meta.workspace); } catch { reason = "原工作目录不存在或已不允许访问"; }
        if (!reason) try {
          if (!await canResume(saved, signal, serverId)) reason = expiredRecord;
        } catch { reason = "暂时无法继续会话，请在电脑上检查服务器连接和配置"; }
      }
      if (findLive(key) || space(serverId).transcripts.load(key)?.meta.updatedAt !== saved.meta.updatedAt) throw new MobileFailure("changed", "会话已更改");
      return { ...snapshot, resumable: !reason, notResumableReason: reason };
    },
    async resume(key, signal) {
      const existing = findLive(key);
      const record = existing ? undefined : savedRecord(key);
      const id = existing?.meta.id ?? record!.saved.meta.id;
      return serializeResume(id, async () => {
        signal.throwIfAborted();
        const attached = findLive(id);
        if (attached) return liveSnapshot(attached);
        const { owner, saved } = record ?? savedRecord(id);
        if (!saved.resume) throw new MobileFailure("failed", "本机没有这份会话的恢复凭据");
        const stopping = releasing.get(saved.meta.localId!);
        if (stopping) await stopping;
        signal.throwIfAborted();
        if (!await canResume(saved, signal, owner)) throw new MobileFailure("failed", expiredRecord);
        signal.throwIfAborted();
        const running = findLive(id);
        if (running) return liveSnapshot(running);
        const latest = latestForResume(saved, owner);
        if (!isDeepStrictEqual(latest, saved))
          throw new MobileFailure("changed", "保存记录已更改，请重新打开");
        const session = await openInteractive(latest.meta.workspace, savedProfile(latest, owner), { resume: latest, holdResumeSave: true, signal });
        pushSessions();
        return liveSnapshot(session);
      });
    },
    recent,
    async create({ serverId, workspace, ...first }, signal) {
      if (!recent(serverId).includes(workspace)) throw new MobileFailure("bad_request", "只能选最近用过的文件夹");
      try { validateWorkspace(workspace); } catch { throw new MobileFailure("bad_request", "工作目录不存在或已不允许访问"); }
      const session = await openInteractive(workspace, connectionById(serverId), { first, signal });
      session.sendUser(first.text.trim());
      pushSessions();
      return liveSnapshot(session);
    },
    changed: pushSessions,
  };
}

const currentLive = () => (current && live.has(current) ? current : null);
/** Bytes from the renderer (a Uint8Array over IPC); anything else is refused. */
function imageBytes(value: unknown): Uint8Array {
  if (!ArrayBuffer.isView(value)) throw new Error("图片数据无效");
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}
function reviewSession(localId?: string) {
  const session = currentLive();
  if (!session || !localId || session.meta.localId !== localId) throw new Error("会话已切换，请重新查看待确认的操作");
  return session;
}
const actionSession = (id?: string) => targetSession(inSpace(), current, id);
const fileBrowsers = new Map<string, WorkspaceFiles>();
/**
 * Dropped files on the start page resolve against the folder chosen there (no session yet); everywhere else against
 * the session's workspace. The folder is checked like any workspace a session would start in.
 */
const startFolders = new Map<string, WorkspaceFiles>();
function filesFor(target: unknown): WorkspaceFiles {
  if (typeof target === "object" && target !== null && "workspace" in target) {
    const workspace = (target as { workspace: unknown }).workspace;
    if (typeof workspace !== "string" || !path.isAbsolute(workspace)) throw new Error("工作文件夹无效");
    validateWorkspace(workspace);
    let files = startFolders.get(workspace);
    if (!files) {
      if (startFolders.size >= 8) startFolders.clear();
      files = new WorkspaceFiles(new Workspace(workspace, { userData: app.getPath("userData") }));
      startFolders.set(workspace, files);
    }
    return files;
  }
  return sessionFiles(String(target));
}
function sessionFiles(id: string): WorkspaceFiles {
  const running = inSpace().find((s) => s.meta.id === id);
  if (running) return running.files;
  const saved = space().transcripts.load(id);
  if (!saved) throw new Error("找不到这个会话");
  validateWorkspace(saved.meta.workspace);
  let files = fileBrowsers.get(id);
  if (!files) { files = new WorkspaceFiles(new Workspace(saved.meta.workspace, { userData: app.getPath("userData") })); fileBrowsers.set(id, files); }
  return files;
}

function describe(s: Schedule): { text: string; next?: number; error?: string } {
  try {
    validateSchedule(s);
    const text = s.type === "cron" ? describeCron(s.expr) : `一次：${formatLocalTime(s.at)}`;
    return { text, next: firstRun(s, Date.now()) };
  } catch (e: any) { return { text: "", error: String(e?.message ?? e) }; }
}

const connectionNotified = new Set<string>();

// Issue #20: what the file-link menu does on this computer. Tests record instead of opening anything or touching
// the clipboard. "在编辑器中打开" opens a document as text (VS Code at the line when installed, otherwise the default
// text editor via `open -t`), never with the file's default application.
function recordFileAction(action: string, absolute: string, line?: number, owner = selectedId) {
  const file = space(owner).paths.actions;
  appendFileSync(file, JSON.stringify({ action, path: absolute, line }) + "\n", { mode: 0o600 });
}
const vscodeInstalled = () => ["/Applications", path.join(os.homedir(), "Applications")].some((dir) => existsSync(path.join(dir, "Visual Studio Code.app")));
const fileActionDeps = (owner: string) => ({
  openInEditor: async (absolute: string, line?: number) => {
    if (testing) return recordFileAction("editor", absolute, line, owner);
    if (process.platform === "win32") {
      const editor = windowsEditorCommand(absolute, process.env.SystemRoot!);
      const child = spawn(editor.file, editor.args, editor.options);
      await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
      child.unref();
      return;
    }
    if (process.platform !== "darwin") throw new Error("目前只支持在 macOS 上用编辑器打开");
    if (vscodeInstalled()) return shell.openExternal(vscodeUrl(absolute, line));
    await new Promise<void>((resolve, reject) => execFile("/usr/bin/open", ["-t", absolute], (error) => error ? reject(new Error("未能用文本编辑器打开这个文件")) : resolve()));
  },
  reveal: (absolute: string) => { if (testing) recordFileAction("finder", absolute, undefined, owner); else shell.showItemInFolder(absolute); },
  copy: (text: string) => { if (testing) recordFileAction("copy", text, undefined, owner); else clipboard.writeText(text); },
});

/** Issue #20: Markdown export. Only metadata and rows go in; the saved resume credentials never do. */
async function exportSession(id: string): Promise<string | null> {
  const running = inSpace().find((s) => s.meta.id === id);
  const saved = running ? undefined : space().transcripts.load(id);
  if (!running && !saved) throw new Error("找不到这个会话");
  const meta = running ? { ...running.meta } : saved!.meta;
  const markdown = sessionMarkdown(meta, running ? running.items : saved!.items);
  let file: string | undefined;
  const directory = space().paths.exports;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (testing) {
    file = path.join(directory, exportFileName(meta.title));
  } else {
    const result = await dialog.showSaveDialog(win!, { title: "导出为 Markdown", defaultPath: path.join(directory, exportFileName(meta.title)),
      filters: [{ name: "Markdown", extensions: ["md"] }], properties: ["createDirectory", "showOverwriteConfirmation"] });
    if (result.canceled || !result.filePath) return null;
    file = result.filePath;
  }
  // A plain write: the folder is the user's choice and keeps its permissions; a new file is owner-only.
  writeFileSync(file, markdown, { mode: 0o600 });
  return file;
}

function archiveIds() {
  return spaceIds(app.getPath("userData")).filter(id => !schedulers.has(id));
}

function showArchive(owner: string, id: string) {
  cancelAutoResume();
  if (!archiveIds().includes(owner)) throw new Error("未找到这份历史");
  const saved = space(owner).transcripts.load(id);
  if (!saved) throw new Error("找不到这个会话");
  current = null;
  lastSession.update(null);
  view = { meta: saved.meta, items: saved.items, status: "closed", live: false, archive: true };
  pushView();
}

function makeScheduler(id: string) {
  if (appReady) void space(id).processes.reapPrevious();
  return new Scheduler({
    file: space(id).paths.schedules,
    validateWorkspace,
    start: async (task, note) => {
      if (task.connectionId !== undefined && task.connectionId !== id) throw new Error("任务不属于这台服务器");
      // Issue #68: the previous run, if it only has background work left, does not hold this one back: it ends now.
      for (const s of inSpace(id)) if (s.meta.taskId === task.id) runGuards.get(s)?.endLingering("下一次运行开始了，上一次留下的后台任务已停止");
      // Issue #68: the run has started only once the server accepted the session; until then a failure is one the
      // scheduler retries (an unreachable server would otherwise leave a session reconnecting in the background).
      let handshake!: () => void;
      const shaken = new Promise<void>(resolve => { handshake = resolve; });
      const session = await openSession(task.workspace, connectionById(id), { task, onHandshake: () => handshake() });
      if (session.status === "connecting") await shaken;
      if (session.status !== "ready" && session.status !== "busy") {
        const error = handshakeError(session);
        await session.close();
        throw error;
      }
      if (note) session.items.push({ kind: "notice", id: `note-${Date.now()}`, message: note });
      pushSessions();
      return session.meta.id;
    },
    isRunning: (taskId) => inSpace(id).some((s) => s.meta.taskId === taskId && !completedRuns.has(s) && !runGuards.get(s)?.lingering && s.status !== "closed"),
    onChange: (tasks: ScheduledTask[], prefs: SchedulerPrefs) => { if (id === selectedId) emit({ type: "tasks", tasks, prefs }); updatePowerBlock(); },
    onLaunchFailed: (task, message) => notify("scheduled", `定时任务「${task.title}」没能启动`, message, undefined, id),
    onSaveError: (error) => reportStateWarning(`schedules-save:${id}`,
      `定时任务的运行记录没能保存到磁盘（${(error as NodeJS.ErrnoException)?.code ?? "未知错误"}）。任务照常运行，结果可能没有记下；请检查磁盘空间和应用数据目录的权限。`),
  });
}

/** Which server an SSH profile reaches on its host: managed under ~/.heyclaude, or a preinstalled one under its data root. */
function serverPlace(profile: { kind: string; isolation?: string; preinstalledRoot?: string }): string {
  return profile.kind === "ssh" && profile.isolation === "preinstalled" ? `preinstalled:${profile.preinstalledRoot ?? DEFAULT_PREINSTALLED_ROOT}` : "managed";
}

function applySettings(patch: SettingsPatch) {
  const previous = autoResume ? connectionById(selectedId) : undefined;
  const oldProfiles = patch.connections ? store.getSettings().connections ?? [] : [];
  if (patch.connections) {
    for (const old of oldProfiles) {
      if (!inSpace(old.id).length) continue;
      const next = patch.connections.find(c => c.id === old.id);
      if (!next || connectionIdentity(next) !== connectionIdentity(old)) {
        throw new Error(`「${old.name}」还有活动会话，请先断开会话再更换地址或移除连接。`);
      }
      // Another run mode or data root is another server: the sessions on this one would lose it.
      if (serverPlace(next) !== serverPlace(old)) throw new Error(`「${old.name}」还有活动会话，请先断开会话再更改运行方式或数据目录。`);
    }
  }
  const archiveWasOff = store.getSettings().autoArchive === false;
  const settings = store.saveSettings(patch ?? {});
  if (archiveWasOff && patch.autoArchive === true) setImmediate(() => autoArchiveSweep());
  if (patch.theme !== undefined) applyTheme(settings.theme);
  if (patch.maxRunning !== undefined) runQueue.setLimit(settings.maxRunning!);
  // The local-skills switch takes effect at once for reads and for the start page's / menu; an open conversation's
  // menu follows at its next update, and what Claude was already told stays in that conversation.
  localSkillsOn = settings.localSkills !== false;
  if (patch.localSkills !== undefined && !view.meta && view.aux) { view.aux = startPageAux(); pushView(); }
  for (const old of oldProfiles) {
    const next = settings.connections?.find(c => c.id === old.id);
    if (!next || connectionIdentity(old) !== connectionIdentity(next) || old.authMode !== next.authMode || old.apiBaseUrl !== next.apiBaseUrl || serverPlace(old) !== serverPlace(next)) {
      if (old.id === selectedId && view.memoryLow) {
        retries.delete(view);
        delete view.memoryLow;
        pushView();
      }
      // Issue #72 F: deleted or moved to another host (refused above while sessions use it): stop polling, drop the forward.
      if (old.kind === "ssh") remote.forgetProfile(old.id, !next || connectionIdentity(old) !== connectionIdentity(next) || serverPlace(old) !== serverPlace(next));
      modelCatalogs.delete(old.id);
      commandCatalogs.delete(old.id);
      skillServers.delete(old.id);
      commandFetches.delete(old.id);
      quotaCache.delete(old.id);
    }
  }
  const edited = patch.connections?.find(c => c.id === selectedId);
  const cancelForSettings = previous && (autoResume?.startup && settings.autoResume === false || settings.selectedConnectionId !== selectedId
    || JSON.stringify(previous) !== JSON.stringify(settings.connections!.find(c => c.id === selectedId))
    || [edited?.apiKey, edited?.token, patch.apiKey, patch.token].some(v => typeof v === "string"));
  if (cancelForSettings) cancelAutoResume();
  const changed = selectedId !== (settings.selectedConnectionId ?? "");
  selectedId = settings.selectedConnectionId ?? "";
  if (patch.connections) syncSpaceSchedulers(schedulers, settings.connections!, makeScheduler, testing ? 2_000 : 20_000);
  if (changed) { fileBrowsers.clear(); resetView(); }
  else if (!view.meta && patch.connections) { view.aux = startPageAux(); pushView(); }
  if (!autoResume && !changed && (patch.connections || cancelForSettings) && view.meta && !view.live && !view.archive) {
    const saved = space().transcripts.load(view.meta.id);
    if (saved) showSaved(saved);
  }
  emit({ type: "settings", settings });
  if (changed || patch.connections) {
    pushSessions();
    if (schedulers.has(selectedId)) emit({ type: "tasks", tasks: activeScheduler().list(), prefs: activeScheduler().prefs });
    updatePowerBlock();
  }
  return settings;
}

if (primaryInstance) app.whenReady().then(async () => {
  protocol.handle(PREVIEW_SCHEME, (request) => previews.respond(request));
  // `npm run dev` runs Electron's own bundle, whose Dock icon is Electron's; a packaged app has its icon in the bundle
  // (scripts/package-app.mjs). The file is outside out/, so it is not packaged.
  // Idle sessions off screen give their server process back after 5 minutes (idle-sessions.ts); not configurable.
  setInterval(() => {
    const visible = new Set([...live].filter(s => s === current || mobile?.gateway?.watching(s.meta.localId!)));
    const idle = idleSessionsToDisconnect(live, visible, s => lastActive.get(s), Date.now());
    for (const session of idle) {
      const owner = sessionConnections.get(session)?.id;
      if (owner) space(owner).log.write("session", { event: "idle_disconnect", minutes: IDLE_DISCONNECT_MS / 60_000 });
      Promise.resolve().then(() => session.disconnectIdle()).catch(() => { /* became busy in between: try again next round */ }).finally(pushSessions);
    }
  }, 30_000).unref();
  if (!app.isPackaged) try { app.dock?.setIcon(path.join(app.getAppPath(), "packaging/icon-dev.png")); } catch { /* keep Electron's */ }
  // Issue #23: the window no longer waits for a slow login shell; openSession waits instead, so sessions,
  // their background tasks and language servers all start with the final environment. A fallback is shown.
  void startCommandEnvironment(app.isPackaged, {
    log: (message) => reportStateWarning("login-environment", `${message}命令里可能找不到登录 shell 才加进 PATH 的工具（例如 nvm、fnm 安装的 node）。`),
  });
  // Issue #15: self-update. Only its own timers and the settings window's buttons start anything (see controller.ts).
  // Issue #72 G: made before the data migration and everything after it, so that a release whose startup throws
  // there can still receive its fix (the catch at the end of this block).
  const updateTest = testing && process.env.HEYCLAUDE_UPDATE_TEST === "1";
  try {
    updates = new UpdateController({
      dataDir: path.join(app.getPath("userData"), "update"), app: app.isPackaged ? bundleOf(process.execPath) : undefined,
      packaged: app.isPackaged, allowed: !testing || updateTest,
      onChange: (status) => emit({ type: "update_status", status }),
      log: (message) => console.log(`heyclaude update: ${message}`),
      // Issue #72 G: the system proxy settings (or PAC), as Chromium resolves them.
      resolveProxy: (url) => electronSession.defaultSession.resolveProxy(url),
      ...(updateTest ? { firstDelayMs: Number(process.env.HEYCLAUDE_UPDATE_TEST_DELAY_MS) || 1_000 } : {}),
    });
    updates.start();
  } catch (error) {
    updates = undefined;
    console.error(`heyclaude update: not started (${(error as NodeJS.ErrnoException)?.code ?? "error"})`);
  }
  tightenAppStatePermissions(app.getPath("userData"));
  // Issue #72 D: temporaries a crash left between creating and renaming a state file (one instance per data folder).
  removeStaleTemporaries(stateDirectories(app.getPath("userData")), Date.now() - process.uptime() * 1000);
  const previous = store.migrationSettings();
  const root = app.getPath("userData");
  lastSession = new LastSessionStore(path.join(root, "last-session.json"));
  if (migrateSpaces(root, previous.profiles, previous.selected ?? UNASSIGNED)) store.migrateSidebar(id => space(id).transcripts.list());
  store.retireDirectConnections();
  const initial = store.getSettings();
  runQueue.setLimit(initial.maxRunning ?? DEFAULT_MAX_RUNNING);
  selectedId = initial.selectedConnectionId ?? "";
  await reapSpaces(root, id => space(id).processes);
  // Issue #72 E: output folders of background tasks left by a crash or forced quit (only those whose process is gone).
  void sweepStaleTaskDirs();
  for (const c of initial.connections!) {
    if (!spaces.has(c.id)) await space(c.id).processes.reapPrevious();
  }
  const bundled = path.join(here, "../server");
  // Inside the app (out/server, also inside app.asar) or beside it (Contents/Resources/server, for a packager that copies it there; docs/details.md "打包"). Either works.
  const bundleDir = existsSync(bundled) ? bundled : path.join(process.resourcesPath, "server");
  // Issue #23: the smoke test (test/state-startup.smoke.ts) reaches this through Playwright's main-process evaluate.
  if (testing) Object.assign(globalThis, { __heyclaudeLiveCount: () => live.size, __heyclaudeSelfCheck: () => selfCheck({ userData: app.getPath("userData"), bundleDir, resourcesPath: process.resourcesPath, isPackaged: app.isPackaged }) });
  remote = new RemoteManager({
    dataDir: app.getPath("userData"),
    bundleDir,
    connectionLog: id => space(id).log,
    hostKey: effectiveHostKey, checkHostUse,
    // Issue #15 item 6: a dev build never swaps a newer released server back, unless asked to for server work.
    forceOwnServer: !app.isPackaged && process.env.HEYCLAUDE_FORCE_SERVER_DEPLOY === "1",
    inUse: (id) => [...live].some((s) => sessionConnections.get(s)?.id === id),
    onState: (state) => {
      emit({ type: "remote_state", state });
      // Issue #20: once per stop, when automatic retries give up on a server that open sessions use.
      if (state.step === "error" && state.problem?.retryStopped && !connectionNotified.has(state.connectionId)
        && [...live].some((s) => sessionConnections.get(s)?.id === state.connectionId)) {
        connectionNotified.add(state.connectionId);
        notify("connection", "heyClaude 连不上服务器", `${state.problem.reason.split("\n")[0].replace(/。$/, "")}。已停止自动重试。`, inSpace(state.connectionId)[0], state.connectionId);
      }
      if (state.step === "ready") connectionNotified.delete(state.connectionId);
      if (state.step === "error" && state.problem) {
        for (const session of live) if (sessionConnections.get(session)?.id === state.connectionId) session.connectionProblem(state.problem, state.message);
      }
      if (state.step !== "ready") return;
      refreshCatalog(state.connectionId);
      for (const session of live) {
        const connection = sessionConnections.get(session);
        if (!connection || connection.id !== state.connectionId) continue;
        const url = connection.getUrl();
        if (url !== connection.url) { connection.url = url; session.reconnectNow(); }
      }
    },
  });
  // Issue #62: SSH masters a killed or crashed earlier launch left behind.
  void remote.reapStaleMasters().catch(() => {});
  syncSpaceSchedulers(schedulers, initial.connections!, makeScheduler);
  // 自动归档：启动后稍等一会儿（不拖慢启动），之后每小时一次。
  setTimeout(() => autoArchiveSweep(), 15_000).unref();
  setInterval(() => autoArchiveSweep(), 60 * 60_000).unref();
  const phones = mobile = new MobileController(mobileHost(), root, path.join(here, "../renderer"), initial.mobile?.port,
    (enabled, port, idleHours) => { store.saveSettings({ mobile: { enabled, port, idleHours } }); },
    status => emit({ type: "mobile_status", status }), undefined, initial.mobile?.idleHours);
  handle("mobileStatus", () => phones.status());
  handle("setMobileEnabled", (enabled: boolean) => {
    if (typeof enabled !== "boolean") throw new Error("开关值无效");
    return phones.enable(enabled);
  });
  handle("setMobileIdleHours", (hours: number) => { phones.setIdleHours(hours); });
  handle("mobilePairing", (host?: string) => phones.pairing(host));
  handle("revokeMobileDevice", (id: string) => phones.revoke(id));
  if (initial.mobile?.enabled) void phones.enable(true);
  handle("spaceActivity", activity);
  handle("openAttention", (owner: string) => {
    const sessions = inSpace(owner);
    const target = sessions.find(s => s.awaitingUser) ?? sessions.find(s => s.hasPendingWork || s.status !== "ready");
    return openFromNotification(target?.meta.id, owner);
  });
  handle("archivedSessions", () => archiveIds().flatMap(owner => space(owner).transcripts.list().map(meta => ({ owner, meta }))));
  handle("openArchive", showArchive);

  // Keep exactly what this window previewed, even if the updater finishes while the user is typing.
  let feedbackPreview: string | undefined;
  handle("feedbackDiagnostics", () => {
    const connection = store.selectedConnection();
    const { version, release } = compiledBuild();
    feedbackPreview = sanitizeDiagnostics({
      version, release, packaged: app.isPackaged,
      macOS: process.platform === "darwin" ? process.getSystemVersion() : undefined,
      arch: process.arch, electron: process.versions.electron, protocol: PROTOCOL_VERSION, connection,
      serverVersion: connection?.kind === "ssh" ? remote.knownVersion(connection) : undefined,
      updateResult: updates?.lastCode,
    });
    return feedbackPreview;
  });
  handle("openFeedback", async (input: unknown) => {
    const url = feedbackUrl(parseFeedback(input), feedbackPreview);
    if (testing) {
      appendFileSync(space(selectedId || UNASSIGNED).paths.actions, JSON.stringify({ action: "openFeedback", urlLength: url.length }) + "\n", { mode: 0o600 });
      return;
    }
    try { await shell.openExternal(url); }
    catch { throw new Error("无法打开 GitHub"); }
  });
  handle("copyFeedback", async (input: unknown) => {
    const draft = parseFeedback(input);
    await clipboard.writeText(draft.title + "\n\n" + feedbackBody(draft, feedbackPreview));
  });
  handle("getSettings", () => store.getSettings());
  handle("takeStateWarnings", () => takeStateWarnings((message) => emit({ type: "state_warning", message })));
  handle("saveSettings", async (patch: SettingsPatch) => {
    if (patch?.mobile === undefined) return applySettings(patch);
    const { mobile: choice, ...rest } = patch;
    if (typeof choice?.enabled !== "boolean" || choice.port !== undefined) throw new Error("监听端口由电脑自动选择");
    if (choice.idleHours !== undefined) throw new Error("自动关闭的时长请在“手机访问”里选择");
    if (Object.keys(rest).length) applySettings(rest);
    await phones.enable(choice.enabled);
    return store.getSettings();
  });
  handle("remoteAliases", () => remote.aliases());
  handle("sharedSshHosts", async (hosts: string[]) => {
    if (!Array.isArray(hosts) || hosts.length > 50 || hosts.length < 2) return [];
    const config = await readSshConfig();
    const groups = new Map<string, string[]>();
    for (const host of hosts) {
      try {
        const key = sshHostKey(host, config);
        const group = groups.get(key) ?? [];
        group.push(host); groups.set(key, group);
      } catch { /* An incomplete settings draft has no host yet. */ }
    }
    return [...groups.values()].filter(group => group.length > 1);
  });
  handle("remoteState", (id: string) => connectionById(id).kind === "direct" && directStates.has(id) ? directStates.get(id)! : remote.getState(id));
  handle("connectServer", async (id: string) => { await remote.connectWithAuth(sshConnection(id)); return remote.getState(id); });
  handle("authStatus", (id: string) => remote.authStatus(sshConnection(id)));
  handle("authLogin", (id: string) => remote.authLogin(sshConnection(id)));
  handle("authCode", (id: string, code: string) => { sshConnection(id); return remote.authCode(id, code); });
  handle("authLogout", (id: string) => remote.authLogout(sshConnection(id)));
  handle("authCancel", (id: string) => { sshConnection(id); return remote.authCancel(id); });
  // Issue #62: only from the settings button, after the user confirmed that the server's sessions end.
  handle("restartService", async (id: string) => { sshConnection(id); await remote.restartService(id); return remote.getState(id); });
  handle("pickWorkspace", async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ["openDirectory", "createDirectory"], title: "选择工作目录", defaultPath: store.getSettings().lastWorkspace });
    return r.canceled ? null : r.filePaths[0] ?? null;
  });
  handle("showStart", resetView);
  handle("newSession", (workspace: string, id: string, first?: FirstMessage) => startInteractive(workspace, id, first));
  function selectSession(id: string) {
    if (autoResume?.saved.meta.id === id) return;
    if (openPendingStart(String(id))) return;
    cancelAutoResume();
    selectConversation(String(id), inSpace(), id => space().transcripts.load(id), show, openSaved);
  }
  handle("openSession", selectSession);
  handle("discardStart", (key: string) => { if (pendingStarts.delete(String(key))) pushSessions(); });
  handle("continueSession", (id: string, origin?: string) => { checkOrigin(origin); selectSession(id); });
  handle("cancelAutoResume", () => cancelAutoResume(true));
  handle("disconnectSession", async (id: string, owner: string) => {
    checkOrigin(owner);
    const session = inSpace().find(s => s.meta.id === id);
    if (!session) throw new Error("会话已经离线");
    const before = view;
    const retry = retries.get(before);
    await session.disconnectIdle("manual");
    if (retry && before.memoryLow && selectedId === owner && view.meta?.id === before.meta?.id) {
      memoryCard(new MemoryLow(before.memoryLow), retry);
    }
  });
  handle("retrySession", async (owner: string) => {
    checkOrigin(owner);
    const retry = retries.get(view);
    if (!retry) return;
    retries.delete(view);
    delete view.memoryLow;
    pushView();
    await retry();
  });
  handle("networkOnline", () => recoverConnections());
  // Issue #22: the folder of connection.log (SSH steps and session connections). Tests record instead of opening it.
  handle("openLogFolder", (id: string = selectedId) => openLogFolder(space(connectionById(id).id).log, (dir) => {
    if (testing) { recordFileAction("logs", dir, undefined, id); return ""; }
    return shell.openPath(dir);
  }));
  handle("testDropConnection", () => {
    if (!testing) throw new Error("仅测试环境可断开连接");
    currentLive()?.dropConnection();
  });
  handle("getView", () => {
    const initialView = view;
    if (startAutoResume) { const start = startAutoResume; startAutoResume = undefined; setImmediate(start); }
    return initialView;
  });
  handle("listSessions", sidebarSessions);
  handle("renameSession", (id: string, title: string) => {
    const running = inSpace().find((s) => s.meta.id === id);
    if (running) running.rename(title);
    else space().transcripts.rename(id, title);
    if (!view.archive && view.meta?.id === id) {
      if (running) show(running);
      else { view.meta.title = space().transcripts.load(id)!.meta.title; pushView(); }
    }
    pushSessions();
  });
  handle("deleteSession", async (id: string) => {
    if (autoResume?.saved.meta.id === id) cancelAutoResume();
    const running = inSpace().find((s) => s.meta.id === id);
    const local = space();
    const draftKeys = new Set([id, draftKey(id), ...(running?.meta.localId ? [running.meta.localId] : [])]);
    if (running) {
      await running.close();
      running.forget();
      live.delete(running);
    }
    local.transcripts.delete(id);
    if (lastSession.value?.connectionId === local.id && lastSession.value.sessionId === id) lastSession.update(null);
    fileBrowsers.delete(id);
    for (const key of draftKeys) local.drafts.delete(key);
    const sidebar = store.getSettings().sidebar;
    if (local.id === selectedId && sidebar?.pinnedSessions.includes(id)) emit({ type: "settings", settings: store.saveSettings({ sidebar: { ...sidebar, pinnedSessions: sidebar.pinnedSessions.filter((p) => p !== id) } }) });
    if (!view.archive && local.id === selectedId && view.meta?.id === id) {
      current = null;
      view = { meta: null, items: [], status: "idle", live: false, aux: startPageAux() };
      pushView();
    }
    updatePowerBlock(); pushSessions();
  });
  handle("archiveSessions", (ids: unknown, archived: unknown) => {
    if (!Array.isArray(ids) || ids.length > 5000 || typeof archived !== "boolean") throw new Error("归档参数无效");
    const local = space();
    let changed = 0, skipped = 0;
    for (const id of new Set(ids.filter((v): v is string => typeof v === "string"))) {
      const running = inSpace().find((s) => s.meta.id === id || s.meta.localId === id);
      // 正在用的会话不收起来：运行中、等你回复、有后台任务，或启动时正在自动接上。
      if (archived && (autoResume?.saved.meta.id === id
        || running && (running.status === "busy" || running.awaitingUser || running.hasBackgroundWork || running.hasPendingWork))) { skipped++; continue; }
      try {
        if (running ? running.setArchived(archived) : local.transcripts.setArchived(id, archived)) changed++;
      } catch { skipped++; }
    }
    if (changed) pushSessions();
    return { changed, skipped };
  });
  handle("listWorkspaceFiles", (id: string) => sessionFiles(id).list());
  handle("readWorkspaceFile", (id: string, file: string) => sessionFiles(id).read(file));
  handle("previewWorkspaceFile", async (id: string, file: string) => {
    if (!previewType(String(file))) throw new Error("这种文件不能预览");
    const info = await sessionFiles(String(id)).describe(String(file));
    return { ...previews.register(info.absolute, info.size), path: info.path, size: info.size };
  });
  handle("previewWorkspaceDocument", (id: string, file: string) => previewDocument(sessionFiles(String(id)), String(file)));
  handle("resolveWorkspacePath", (target: unknown, file: string) => filesFor(target).relative(file));
  // "复制到工作区": only after the user dropped files from outside the workspace and clicked the button.
  handle("importToWorkspace", (target: unknown, sources: string[]) =>
    importIntoWorkspace(sources, filesFor(target).importTarget(), { userData: app.getPath("userData") }));
  // "添加文件…": the system's file dialog, opened here (never a path the page made up), then sorted like dropped files.
  handle("pickFiles", async (id: string) => {
    const files = sessionFiles(String(id));
    const chosen = await dialog.showOpenDialog(win!, { properties: ["openFile", "multiSelections"], title: "添加文件" });
    return chosen.canceled || !chosen.filePaths.length ? null : sortPickedFiles(chosen.filePaths, files, { userData: app.getPath("userData") });
  });
  handle("listChanges", (id: string) => {
    const running = inSpace().find((s) => s.meta.id === id);
    if (running) return running.listChanges();
    const saved = space().transcripts.load(id);
    if (!saved) throw new Error("找不到这个会话");
    return (saved.changes ?? []).map(({ undoId: _, ...change }) => change);
  });
  handle("getDraft", (id: string) => typeof id === "string" && !view.archive ? space().drafts.get(draftKey(id)) : "");
  handle("saveDraft", (id: string, text: string, owner: string = selectedId) => {
    if (!schedulers.has(owner) || typeof id !== "string" || typeof text !== "string") return;
    space(owner).drafts.set(draftKey(id, owner), text);
  });
  // Issue #83: the images waiting in a composer. They are checked like attached ones when they are put back.
  handle("getDraftImages", (id: string) => typeof id === "string" && !view.archive ? space().drafts.getImages(draftKey(id)).map(b => new Uint8Array(b)) : []);
  handle("saveDraftImages", (id: string, images: unknown, owner: string = selectedId) => {
    if (!schedulers.has(owner) || typeof id !== "string" || !Array.isArray(images)) return;
    space(owner).drafts.setImages(draftKey(id, owner), images.map(i => imageBytes(i)));
  });
  handle("fileAction", (id: string, file: string, action: FileAction, line?: number) => runFileAction(sessionFiles(String(id)), file, action, line, fileActionDeps(selectedId)));
  handle("exportSession", (id: string) => exportSession(String(id)));
  // The embedded terminal: the user's own shell, driven only by the window. Its folder comes from the session here,
  // never from the page, and its input and output never go to the server.
  handle("terminalOpen", async (id: string, cols: number, rows: number) => {
    if (quitting) throw new Error("应用正在退出");
    const running = inSpace().find((s) => s.meta.id === String(id));
    let cwd = running?.cwd;
    if (!cwd) {
      const saved = space().transcripts.load(String(id));
      if (!saved) throw new Error("找不到这个会话");
      validateWorkspace(saved.meta.workspace);
      cwd = saved.meta.workspace;
    }
    await commandEnvironmentReady();
    return (await terminalManager()).open(cwd, cols, rows);
  });
  handle("terminalInput", async (id: string, data: string) => { terminals?.write(String(id), data); });
  handle("terminalResize", async (id: string, cols: number, rows: number) => { terminals?.resize(String(id), cols, rows); });
  handle("terminalScrollback", async (id: string) => terminals?.scrollback(String(id)));
  handle("terminalClose", async (id: string) => { terminals?.close(String(id)); });
  handle("taskOutput", (id: string, taskId: string) => {
    const running = inSpace().find((s) => s.meta.id === id);
    if (!running) throw new Error("后台任务所属会话已结束");
    return running.bg.output(taskId, 40);
  });
  handle("send", async (text: string, images?: unknown, localId?: string, nextStepId?: string) => {
    // Issue #21: pasted or dropped images arrive as bytes and are checked again here (header, size, count).
    const blocks = Array.isArray(images) ? images.map((bytes) => userImageFromBytes(imageBytes(bytes))) : [];
    checkImageCount(blocks.length, blocks.reduce((total, block) => total + Buffer.byteLength(block.data, "base64"), 0));
    if (typeof text !== "string" || (!text.trim() && !blocks.length)) return;
    let s = currentLive();
    // A saved conversation reconnects silently: a message typed meanwhile waits for it, then goes to that same session.
    if (!s && view.resumeOnSend && view.meta && view.meta.localId === localId) {
      const saved = space().transcripts.load(view.meta.id);
      if (saved) openSaved(saved);
    }
    const attempt = !s && view.autoResuming ? autoResume : undefined;
    if (attempt && (localId === undefined || localId === attempt.saved.meta.localId)) {
      const resumed = await attempt.done;
      if (currentLive() !== resumed || resumed.meta.id !== attempt.saved.meta.id) throw new Error("当前会话已更改，消息没有发出，已放回输入框");
      s = resumed;
      localId = resumed.meta.localId;
    }
    if (!s || (localId !== undefined && localId !== s.meta.localId)) throw new Error("当前会话已更改，请重新查看输入框");
    // `/btw <问题>` goes to the side (side-question.ts), never into the conversation.
    if (nextStepId === undefined && sendSideQuestion(s, text, blocks.length)) return;
    s.sendUser(text.trim(), blocks, nextStepId);
  });
  // Issue #93: messages for after the running turn, on the conversation on screen only (as with "send").
  const queueSession = (localId: unknown) => {
    const s = currentLive();
    if (!s || typeof localId !== "string" || localId !== s.meta.localId) throw new Error("当前会话已更改，请重新查看输入框");
    return s;
  };
  handle("queueNext", (text: string, images?: unknown, localId?: string) => {
    const blocks = Array.isArray(images) ? images.map((bytes) => userImageFromBytes(imageBytes(bytes))) : [];
    checkImageCount(blocks.length, blocks.reduce((total, block) => total + Buffer.byteLength(block.data, "base64"), 0));
    if (typeof text !== "string" || (!text.trim() && !blocks.length)) return;
    const s = queueSession(localId);
    if (sendSideQuestion(s, text, blocks.length)) return;
    s.queueNext(text.trim(), blocks);
  });
  handle("withdrawNext", (localId: string, id: string) => queueSession(localId).withdrawNext(String(id)));
  handle("resumeNext", (localId: string) => queueSession(localId).resumeNext());
  handle("insertNext", (localId: string, id: string) => queueSession(localId).insertNext(String(id)));
  handle("clearNext", (localId: string) => queueSession(localId).clearNext());
  handle("dismissSideQuestion", (localId?: string) => {
    const s = currentLive();
    if (s && (localId === undefined || localId === s.meta.localId)) s.dismissSide();
  });
  handle("inspectImage", (bytes: unknown) => {
    const data = imageBytes(bytes);
    const { mimeType, width, height } = userImageFromBytes(data);
    return { mimeType, ...(width && height ? { width, height } : {}), bytes: data.byteLength };
  });
  // Issue #21: 编辑重发 / 从这里分叉. The new conversation starts from a copy of the source's transcript on the server.
  handle("forkSession", (id: string, messageId: string, kind: ForkKind, origin?: string) => interactiveRequest(async () => {
    checkOrigin(origin);
    if (kind !== "edit" && kind !== "branch") throw new Error("分叉方式无效");
    const running = inSpace().find((s) => s.meta.id === id);
    const source = running ? running.forkSource() : space().transcripts.load(String(id));
    if (!source) throw new Error("找不到这个会话");
    if (!source.resume) throw new Error("这个会话在服务器上没有记录，不能分叉");
    validateWorkspace(source.meta.workspace);
    const plan = forkPlan(source.items, String(messageId), kind);
    const originView = view;
    const session = await openInteractive(source.meta.workspace, savedProfile(source), { fork: {
      sessionId: source.resume.sessionId, secret: source.resume.secret, serverUrl: source.resume.serverUrl,
      ...(plan.beforeMessageId ? { beforeMessageId: plan.beforeMessageId } : {}), items: plan.items,
      title: source.meta.title, sourceId: source.meta.id, kind, modelChoice: source.meta.modelChoice,
    } });
    // The new composer opens with the message's text (the draft store hands it to ComposerHandle.setDraft).
    if (plan.draft) space(session.meta.connectionId).drafts.set(session.meta.id, plan.draft);
    if (originView === view) show(session);
    pushSessions();
    return { droppedImages: plan.droppedImages };
  }));
  handle("resendMessage", (id: string) => {
    const s = currentLive();
    if (!s) throw new Error("请先新建会话");
    s.resend(String(id));
  });
  handle("cancelQueued", (localId: string, ticket: string) => {
    const session = currentLive();
    if (!session || session.meta.localId !== localId || typeof ticket !== "string") return;
    const result = session.cancelQueued(ticket);
    if (result?.text) {
      const drafts = space(session.meta.connectionId).drafts;
      drafts.set(session.meta.id, [result.text, drafts.get(session.meta.id)].filter(Boolean).join("\n"));
    }
    return result;
  });
  handle("continueTurn", () => {
    const s = currentLive();
    if (!s) throw new Error("请先新建会话");
    s.continueTurn();
  });
  handle("interrupt", () => currentLive()?.interrupt());
  handle("stopCommand", (id: string) => { currentLive()?.stopCommand(String(id)); });
  handle("toolImage", (id: string) => currentLive()?.toolImage(String(id)));
  handle("previewShow", (sessionId?: string) => { actionSession(sessionId)?.showPreview(); });
  handle("previewClose", (sessionId?: string) => { actionSession(sessionId)?.closePreview(); });
  handle("compact", () => {
    const s = currentLive();
    if (!s) throw new Error("请先新建会话");
    s.compact();
  });
  handle("setModel", (choice: { model?: unknown; effort?: unknown }) => {
    const s = currentLive();
    if (!s) throw new Error("请先新建会话");
    if (!choice || typeof choice !== "object") throw new Error("模型选择无效");
    s.switchModel({ ...(typeof choice.model === "string" ? { model: choice.model } : {}),
      ...(choice.effort !== undefined ? { effort: choice.effort as never } : {}) });
  });
  handle("decidePeerMessage", (id: unknown, decision: unknown, localId: unknown) => {
    if (typeof id !== "string" || !id || typeof localId !== "string" || !localId || (decision !== "release" && decision !== "drop"))
      throw new Error("消息处理参数无效");
    reviewSession(localId).decidePeerMessage(id, decision);
  });
  handle("decide", (id: string, d: Decision, localId?: string) => {
    if (!["allow", "deny", "always"].includes(d)) throw new Error("bad decision");
    reviewSession(localId).decide(String(id), d);
    pushSessions();
  });
  handle("answer", (id: string, answers: QuestionAnswer[], localId?: string) => reviewSession(localId).answer(String(id), answers));
  handle("skipQuestion", (id: string, localId?: string) => reviewSession(localId).skipQuestion(String(id)));
  handle("reviewPlan", (id: string, approved: boolean, comment?: string, localId?: string) => reviewSession(localId).reviewPlan(String(id), approved, comment));
  handle("setMode", (mode: Mode) => {
    if (!["ask", "acceptEdits", "auto", "plan", "bypass"].includes(mode)) throw new Error("审批模式无效");
    const session = currentLive();
    if (!session) throw new Error("请先新建会话");
    session.setMode(mode);
    // Plan mode belongs to this conversation; new sessions use the last ordinary mode. Bypass is never a new
    // conversation's default either: each conversation is switched to it on purpose (and confirmed there).
    if (mode !== "plan" && mode !== "bypass" && !session.meta.taskId) emit({ type: "settings", settings: store.saveSettings({ mode }) });
  });
  handle("undo", (id: string, sessionId?: string, force?: boolean) => actionSession(sessionId)?.undo(String(id), force === true));
  handle("stopTask", (id: string, sessionId?: string) => actionSession(sessionId)?.stopTask(String(id)));
  handle("wakeNow", (sessionId?: string) => actionSession(sessionId)?.wakeNow());
  handle("cancelWakeup", (sessionId?: string) => actionSession(sessionId)?.cancelWakeup());

  handle("listTasks", () => ({ tasks: schedulers.get(selectedId)?.list() ?? [], prefs: schedulers.get(selectedId)?.prefs ?? { keepAwake: false } }));
  handle("saveTask", (draft: TaskDraft) => activeScheduler().save(draft, "user", store.selectedConnection().id));
  handle("deleteTask", (id: string) => activeScheduler().delete(String(id)));
  handle("runTaskNow", (id: string) => activeScheduler().runNow(String(id)));
  handle("setSchedulerPrefs", (p: Partial<SchedulerPrefs>) => { const r = activeScheduler().setPrefs(p ?? {}); updatePowerBlock(); return r; });
  handle("describeSchedule", (s: Schedule) => describe(s));

  const updater = () => { if (!updates) throw new Error("自动更新没有启动（应用数据目录不可写？）"); return updates; };
  // Issue #72 G: the page asks for this as soon as it has rendered; that is when the start counts as working.
  handle("updateStatus", () => { updates?.confirmStartup(); return updates?.status() ?? { release: 0, version: "dev", deviceId: "", available: false, reason: "自动更新没有启动。", enabled: false, checking: false, notices: [] }; });
  handle("setAutoUpdate", (enabled: unknown) => { if (typeof enabled !== "boolean") throw new Error("开关值无效"); return updater().setEnabled(enabled); });
  handle("checkForUpdate", () => updater().check(true));
  handle("cancelPendingUpdate", () => updater().cancelPending());
  handle("dismissUpdateNotices", () => { updates?.dismissNotices(); });
  handle("restartToUpdate", () => {
    if (testing) throw new Error("测试进程不重启");
    // Issue #71: checks once more before quitting; rejects with the reason when the release was taken back.
    return updater().requestRestart([...live].some(s => s.awaitingUser || s.hasPendingWork || ["busy", "connecting", "reconnecting"].includes(s.status)),
      () => dialog.showMessageBoxSync(win!, {
        type: "question", message: "有会话正在运行或等待确认，现在重启吗？",
        detail: "当前工作会中断。服务器上的会话记录会保留，重启后可以接着聊。",
        buttons: ["取消", "立即重启"], defaultId: 0, cancelId: 0, noLink: true,
      }) === 1, () => app.quit());
  });

  const last = lastSession.value;
  const saved = initial.autoResume !== false && last?.connectionId === selectedId ? space().transcripts.load(last.sessionId) : null;
  if (saved && shouldAutoResume(initial.autoResume, selectedId, last, saved)) {
    openSaved(saved, true);
  } else lastSession.update(null);
  registerPluginSwitch(handle); // settings → 插件: the switch works with plugins off too
  plugins = await startPlugins({ testing, window: () => win, preload: path.join(here, "../preload/plugin.cjs"),
    sessions: () => ({ records: listSessions(), running: inSpace(selectedId) }), live: () => live, session: id => actionSession(id), handle,
    notify: (title, body) => showNotification({ category: "done", title, body }, true) });
  appReady = true;
  createWindow();
  schedulers.forEach(s => s.startTimer(testing ? 2_000 : 20_000));
  powerMonitor.on("resume", () => {
    recoverConnections();
    updates?.wake();
    schedulers.forEach(s => void s.tick().catch(() => console.error("唤醒后未能保存定时任务，保留原文件。")));
  });
  app.on("activate", () => { if (!win) createWindow(); });
}).catch(async () => {
  const message = "本机服务器空间未能打开。请检查应用数据目录的权限，以及 servers 下是否有同名文件或符号链接。";
  if (testing) console.error(message); else dialog.showErrorBox("无法打开本机记录", message);
  // Issue #72 G: if this release is what fails, a published fix is fetched and put in place before exiting.
  try { await updates?.checkBeforeExit(); } catch { /* exit either way */ }
  app.exit(1);
});

function recoverConnections() {
  const ids = new Set<string>();
  for (const session of live) {
    const connection = sessionConnections.get(session);
    if (connection?.kind === "ssh") ids.add(connection.id);
    session.reconnectNow();
  }
  for (const id of ids) void remote.reconnect(id).catch(() => {});
}

// macOS: closing the window keeps the app (and its scheduler) running; Cmd-Q quits.
app.on("window-all-closed", () => {
  cancelAutoResume(true);
  if (process.platform !== "darwin" || testing) app.quit();
});
let quitting = false;
// The embedded terminal's shells. node-pty (a native addon) is loaded the first time one is opened.
let terminals: TerminalManager | undefined;
async function terminalManager(): Promise<TerminalManager> {
  if (terminals) return terminals;
  const pty = await import("node-pty");
  terminals ??= new TerminalManager(pty.spawn as unknown as PtySpawn, (event) => emit(event));
  return terminals;
}
app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  plugins?.close();
  uiPreviews.closeAll();
  mobile?.stop();
  terminals?.closeAll();
  runQueue.stop();
  schedulers.forEach(s => s.stopTimer());
  cancelAutoResume();
  lastSession?.flush();
  flushDrafts();
  void Promise.allSettled([...live].map((s) => s.close())).finally(async () => { await remote?.dispose(); spaces.forEach(s => s.transcripts.flushIndex()); flushDrafts(); app.quit(); });
});
// Issue #15: windows and sessions are closed by now; a staged update is put in place here.
app.on("will-quit", () => { updates?.applyAtQuit(execPath => app.relaunch({ execPath })); });
