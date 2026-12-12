import type { HeldDecision, HeldStatus, PeerSender } from "./peer-messages";
// Types shared by the main process, the preload bridge and the renderer.
import type { ServerMemory, MemoryRequirement, ToolName, ServerToolName, TodoItem, QuestionAnswer, EffortLevel, ModelChoice, TurnUsage } from "../../../src/protocol";

export type { ToolName, ServerToolName, TodoItem, QuestionAnswer, EffortLevel, ModelChoice, TurnUsage };
export type { AskQuestion } from "../../../src/protocol";

/** How tool calls are approved. */
/** "bypass": nothing is asked, neither by Claude Code nor by this computer's own rules (owner's decision 2026-11-24). */
export type Mode = "ask" | "acceptEdits" | "auto" | "plan" | "bypass";

/** Who let a tool call run (or stopped it). */
export type DecidedBy = "readonly" | "mode" | "rule" | "user" | "session" | "server" | "native";

export type AuthMode = "api-key" | "claude-login";
/**
 * container / none: this app deploys and starts the managed server under the SSH user's ~/.heyclaude.
 * preinstalled: a server someone else's platform runs and upgrades (an image with HeyClaude inside); the app only
 * connects to it under `preinstalledRoot` and never deploys, starts, stops or touches containers.
 */
export type Isolation = "container" | "none" | "preinstalled";
export type Egress = "direct" | "relay";
export interface RelaySettings { client: string; config: string }
export interface ContainerRuntime {
  name: "podman" | "docker";
  rootless: boolean;
  linger?: boolean;
}
interface ConnectionBase {
  id: string;
  name: string;
  apiBaseUrl: string;
  hasApiKey: boolean;
  hasToken: boolean;
}
export interface SshConnection extends ConnectionBase {
  kind: "ssh";
  host: string;
  authMode: AuthMode;
  isolation: Isolation;
  /** isolation "preinstalled": the server's data root on the host (absolute; default DEFAULT_PREINSTALLED_ROOT). */
  preinstalledRoot?: string;
  egress?: Egress;
  relay?: RelaySettings;
  stripBetas: boolean;
  nativeAuto: boolean;
}
export interface DirectConnection extends ConnectionBase {
  kind: "direct";
  testLoopback?: true;
  serverUrl: string;
  authMode: AuthMode;
}
export type Connection = SshConnection | DirectConnection;
export type ConnectionPatch = (Omit<SshConnection, "hasApiKey" | "hasToken"> | Omit<DirectConnection, "hasApiKey" | "hasToken">) & { apiKey?: string; token?: string };
export type RemoteAuthStatus = "unknown" | "logged-in" | "logged-out";
export interface RemoteState {
  connectionId: string;
  step: "idle" | "probe" | "image" | "deploy" | "token" | "start" | "tunnel" | "ready" | "error" | "login";
  message: string;
  isolation?: Isolation;
  egress?: Egress;
  egressIp?: string;
  memory?: ServerMemory;
  runtime?: ContainerRuntime;
  loginUrl?: string;
  needsCode?: boolean;
  authStatus?: RemoteAuthStatus;
  /** Health-check failures (issue #12): the failure without the retry note, and whether automatic retries stopped. */
  problem?: { reason: string; retryStopped: boolean };
  /** Issue #62: the managed container runs but its server does not answer; the user may restart it (restartService). */
  serviceUnresponsive?: boolean;
}

export interface MobileAddress { host: string; kind: "tailscale" | "lan" | "mdns" }
export interface MobileDevice { deviceId: string; name: string; createdAt: number; lastSeenAt?: number; lastAddress?: string }
export interface MobileStatus {
  enabled: boolean; addresses: MobileAddress[]; port?: number; devices: MobileDevice[]; connected: number; notice?: string;
  /** Hours without a phone connection after which phone access turns itself off; 0: never (see MOBILE_IDLE_HOURS). */
  idleHours: number;
}
/**
 * 手机访问 turns itself off after this long without a phone connected (2026-12-09: it was a fixed four hours, too short
 * to reach the computer again the next morning). 0 is "一直开着": the user picks it after reading what that risks.
 * A change of the computer's network addresses still turns it off, whatever is chosen here.
 */
export const MOBILE_IDLE_HOURS = [1, 4, 12, 24, 168, 0] as const;
export const MOBILE_IDLE_DEFAULT = 4;
export const validMobileIdleHours = (value: unknown): value is number => (MOBILE_IDLE_HOURS as readonly unknown[]).includes(value);
export interface MobileSettings { enabled: boolean; port?: number; idleHours?: number }
/** 外观: system follows the operating system; light and dark override it for this app only. */
export type ThemeChoice = "system" | "light" | "dark";
export const THEME_CHOICES: readonly ThemeChoice[] = ["system", "light", "dark"];

export interface Settings {
  mobile?: MobileSettings;
  lastWorkspaceConnectionId?: string;
  serverUrl: string;
  apiBaseUrl: string; // gateway configuration for the managed server
  model: string; // empty = server default
  /** The reasoning effort new conversations start with: the last one the user picked (absent: DEFAULT_EFFORT). */
  effort?: EffortLevel;
  mode: Mode;
  autoResume?: boolean;
  /** 超过 14 天没有交互的会话自动归档。不是 false 就开着。 */
  autoArchive?: boolean;
  promptSuggestions?: boolean;
  /** Absent: follow the system. */
  theme?: ThemeChoice;
  maxRunning?: number;
  allowBroadWorkspace?: boolean; // defaults to false; application/config directories remain forbidden
  /** "把本机技能（~/.claude/skills）告诉 Claude": on unless false. Off: no catalogue is sent and that folder is not readable. */
  localSkills?: boolean;
  /** "让 Claude 看界面": off unless true. Off: conversations have no preview or window capture tools at all. */
  localUi?: boolean;
  /** "改完界面后自动验证": on unless false. Off: the tools stay, Claude uses them only when asked. */
  localUiAutoVerify?: boolean;
  /** Owner switch (tap the version in the settings 5 times): show the run mode of SSH servers and the limit of conversations running at once. */
  ownerOptions?: boolean;
  lastWorkspace?: string;
  hasApiKey: boolean;
  hasToken: boolean;
  connections?: Connection[];
  selectedConnectionId?: string;
  /** Issue #20: which kinds of system notification the app shows. Missing keys are on. */
  notifications?: NotificationPrefs;
  /** Issue #20: how the session list is grouped, and what is pinned to its top. */
  sidebar?: SidebarPrefs;
}

/** Issue #20: one switch per kind of notification the app itself sends (notify_user is separate and has its own limits). */
export type NotificationCategory = "done" | "failed" | "approval" | "question" | "scheduled" | "connection";
/** `sound`: 完成和需要你输入时的提示音（attention-sound.ts）, on unless false. */
export type NotificationPrefs = Partial<Record<NotificationCategory | "sound", boolean>>;
export interface SidebarPrefs { collapsedGroups?: string[]; groupBy: "date" | "project"; pinnedSessions: string[]; pinnedProjects: string[] }

/** Fields the renderer may change. Secrets are write-only: send a string to replace, omit to keep. */
export interface SettingsPatch {
  mobile?: MobileSettings;
  serverUrl?: string;
  apiBaseUrl?: string;
  model?: string;
  effort?: EffortLevel;
  mode?: Mode;
  autoResume?: boolean;
  autoArchive?: boolean;
  promptSuggestions?: boolean;
  theme?: ThemeChoice;
  maxRunning?: number;
  allowBroadWorkspace?: boolean;
  localSkills?: boolean;
  localUi?: boolean;
  localUiAutoVerify?: boolean;
  ownerOptions?: boolean;
  apiKey?: string;
  token?: string;
  connections?: ConnectionPatch[];
  selectedConnectionId?: string;
  notifications?: NotificationPrefs;
  sidebar?: SidebarPrefs;
}

/**
 * What the user chose with "添加文件…", sorted like dropped files: `inside` are workspace paths to reference, `outside`
 * absolute paths to copy into the workspace, `images` (from outside the workspace) go with the message, and
 * `problems` are sentences about files that were left out.
 */
export interface PickedFiles { inside: string[]; outside: string[]; images: Array<{ name: string; mimeType: string; bytes: Uint8Array }>; problems: string[] }

export type ToolStatus = "pending" | "awaiting" | "running" | "done" | "error" | "denied";

export interface ToolItem {
  kind: "tool";
  id: string;
  parentId?: string; // the server-side Agent call that owns this tool call
  name: ToolName | ServerToolName;
  input: Record<string, unknown>;
  status: ToolStatus;
  decidedBy?: DecidedBy;
  reason?: string; // why it was allowed / why it needs the user
  hardAsk?: boolean; // stopped by a hard rule: must be approved one by one
  permission?: {
    id: string;
    title?: string;
    description?: string;
    reason?: string;
    reasonType?: string;
    suggestions?: unknown[];
    classifierApprovable?: boolean;
    /** AskUserQuestion only: the server offers “跳过” (issue #17). */
    skippable?: boolean;
  };
  result?: string;
  /** Ephemeral local command output; excluded from saved transcripts. */
  liveOutput?: string;
  /** Image metadata only: image bytes stay in the main process / model reply. */
  resultImages?: ImageMeta[];
  /**
   * window_screenshot: the window that was captured for this call. Its picture is shown on the approval card and, once
   * sent, on the result (HeyClaudeApi.toolImage; memory only).
   */
  capture?: { title: string; width: number; height: number; matches: number };
  diff?: string; // unified diff for file edits or a notebook cell's source
  changedPath?: string; // canonical path relative to the granted root, only after a successful edit
  canUndo?: boolean;
  undone?: boolean;
  /** Epoch ms when this call started running and when it reached its final status. Absent on records saved before these fields existed. */
  startedAt?: number;
  endedAt?: number;
  peerApproval?: PeerApproval;
  scheduleApproval?: ScheduleApproval;
  /**
   * The server stopped waiting for this call (protocol `cancel`). cancelled: withdrawn before it ran, or its command
   * was stopped; undelivered: it finished here but the model never received the result. `note` says why.
   */
  delivery?: { state: "cancelled" | "undelivered"; note: string };
  /** Issue #20: the user stopped this one foreground command (终止); the turn went on. */
  stoppedByUser?: boolean;
  /** Issue #20: epoch ms when the row was created. Absent on older records. */
  at?: number;
}

/**
 * Where a user message stands (issue #17). sending: written to the connection, the server has not confirmed it;
 * unconfirmed: the connection dropped or was replaced before the server confirmed it ("可能没有送达"); the rest follow
 * the server's `user_message_status`. Absent on messages to a server without message IDs and on older records.
 */
export type UserDelivery = "sending" | "unconfirmed" | "queued" | "delivered" | "cancelled" | "still_queued";

/** What this computer keeps of an image: its type and size, never its bytes (tool results and user messages alike). */
export type ImageMeta = { mimeType: string; width?: number; height?: number };

/** Issue #21: 编辑重发 (everything before a message) or 从这里分叉 (up to the end of its turn). */
export type ForkKind = "edit" | "branch";

export type UserItem = {
  kind: "user"; id: string; text: string;
  /** Issue #21: images sent with the message (type and size only), or that this server could not take (`unsent`). */
  images?: ImageMeta[];
  imagesUnsent?: boolean;
  delivery?: UserDelivery;
  /** Sent while Claude was working, so it joined the running turn's input. */
  appended?: boolean;
  /** The fixed “继续” request, not text the user typed: displayed in conversation history. */
  continued?: boolean;
  /** Issue #20: epoch ms when the message was sent. Absent on older records. */
  at?: number;
};

/** Issue #20: every row records when it was created (epoch ms); records saved before then have no `at`. */
type Stamped = { at?: number };
export type ChatItem =
  | UserItem
  | ({ kind: "next_step"; id: string } & import("../../../src/protocol").NextStep & Stamped)
  | ({ kind: "assistant"; id: string; text: string } & Stamped)
  | ToolItem
  // costUnknown (issue #63): Claude Code reported a cost, but this turn's share of it is unknown (the first turn after
  // the conversation was continued from its record or forked).
  // sideQuestions: `/btw` questions whose model requests are part of this turn's cost and tokens (turn_end.sideQuestions).
  | ({ kind: "turn"; id: string; subtype: string; costUsd?: number; costUnknown?: boolean; turns?: number; durationMs?: number; contextBefore?: number; idleMs?: number; usage?: TurnUsage; sideQuestions?: number; keepWarms?: number } & Stamped)
  /** Issue #18: readable thinking the API streamed (display only, never intent). */
  | ({ kind: "thinking"; id: string; text: string } & Stamped)
  /** Issue #18: a compaction divider. running until Claude Code reports it finished or failed. */
  | ({ kind: "compaction"; id: string; state: "running" | "done" | "failed"; trigger?: "manual" | "auto"; preTokens?: number; postTokens?: number } & Stamped)
  | ({ kind: "error"; id: string; message: string } & Stamped)
  | ({ kind: "notice"; id: string; message: string; backgroundAgent?: { id: string; description?: string; state: "completed" | "failed" | "stopped" } } & Stamped)
  | ({ kind: "event"; id: string; source: "background-task" | "monitor" | "wakeup" | "session"; text: string; held?: HeldStatus; from?: PeerSender } & Stamped);

/** `images`: pasted or dropped on the start page, sent with the first message (checked again by the main process). */
export interface FirstMessage { text: string; mode: Mode; model: string; effort: EffortLevel | null; images?: Uint8Array[] }
/** Where dropped files are resolved and copied: a session's workspace, or on the start page the folder chosen there. */
export type FilesTarget = string | { workspace: string };

export interface SessionAux {
  /** Plugins: official keep warm (shared/plugins.ts). */
  keepWarm?: import("./plugins").KeepWarmView;
  planReturnsToBypass?: boolean;
  activeNextStep?: string;
  queueAhead?: number;
  queueTicket?: string;
  memory?: ServerMemory;
  subscription?: import("../../../src/protocol").SubscriptionUsage;
  turnStartedAt?: number;
  offlineSince?: number;
  worktree?: { name: string; path: string; branch: string };
  /** Local UI: this conversation's preview window is open on this page. */
  preview?: { url: string; host: string };
  todos?: TodoItem[];
  mode?: Mode;
  nativeAuto?: boolean;
  /** The server takes messages while Claude is working (issue #17). */
  queueMessages?: boolean;
  /** Issue #93: messages queued for after the running turn (text, image count); paused after the user stopped a turn. */
  nextQueue?: Array<{ id: string; text: string; images: number }>;
  nextPaused?: boolean;
  /** Issue #21: the server takes images with a message. */
  images?: boolean;
  // ---- issue #18: display data from the server; none of it is user intent ----
  /** How full the context window is, as of the last report. */
  context?: { usedTokens: number; maxTokens: number; autoCompactTokens?: number };
  /** The model is writing a tool call's input (shown until the call itself arrives). */
  preparing?: { name: string; chars: number };
  /** The server takes `compact` (manual compaction). */
  canCompact?: boolean;
  /** The model Claude Code runs, the effort asked for, its built-in list, and whether this server can switch them. */
  model?: { model: string; effort: EffortLevel | null; models?: ModelChoice[]; canSwitch: boolean };
  /** Slash commands Claude Code offers in this session (the composer's / menu). */
  commands?: import("../../../src/protocol").SlashCommandInfo[];
  /** Skills from this computer's ~/.claude/skills that the server was told about (the / menu marks them 本机技能). */
  localSkills?: Array<{ name: string; description: string }>;
  tasks: TaskRecord[];
  wakeup?: { at: number; reason: string };
  /** Delegated workers running in the background (their Agent call ids), shown with a stop control. */
  backgroundAgents?: Array<{ id: string; description?: string }>;
  /** `/btw`: this session's server answers side questions (never for a scheduled task's run). */
  sideQuestion?: boolean;
  /** `/btw`: this session's side-question card. */
  side?: SideCard;
}

/**
 * `/btw`: one side question and its answer, shown in a card above the composer. It exists only in memory while the
 * session is live: it is not a row of the conversation and is never saved, exported or sent to Claude again.
 */
export interface SideCard {
  id: string;
  question: string;
  /** What has arrived so far while answering; the whole answer when done. Empty for an error. */
  answer: string;
  state: "answering" | "done" | "error";
  /** Why there is no answer (Chinese text for the card). */
  error?: string;
}

export interface PeerApproval {
  action: "send" | "start";
  targetId?: string;
  directToBypass?: true;
  afterPlan?: Exclude<Mode, "plan">;
  title: string;
  workspace: string;
  mode: Mode;
  text: string;
}

export interface SessionMeta {
  startedBy?: { id: string; title: string };
  connectionId?: string;
  connectionName?: string; // retained for history when the profile is removed
  id: string;
  title: string;
  workspace: string;
  model: string;
  createdAt: number;
  updatedAt: number;
  taskId?: string; // set for runs started by a scheduled task
  localId?: string; // never changes for a live session (its id becomes the server's session id once connected)
  online?: boolean;
  background?: boolean;
  running?: boolean; // a live session that is still working (listing only)
  queueAhead?: number;
  /** Issue #18: the model and effort the user picked in this conversation, used again when it is continued. */
  modelChoice?: { model?: string; effort?: EffortLevel | null };
  /**
   * Issue #64: this conversation's approval mode, and the mode approving a plan returns to, used again when it is
   * continued (after an idle disconnect, a queue hand-over or a restart) instead of the settings' default.
   */
  modeChoice?: { mode: Mode; afterPlan: Exclude<Mode, "plan"> };
  /** Issue #64: the worktree this conversation was in, re-entered (after checking it) when it is continued. */
  worktree?: { name: string; path: string; branch: string };
  needsInput?: boolean; // a live session waiting for the user's approval (listing only)
  unread?: boolean; // its turn ended while another conversation was on screen, not opened since (listing only)
  /** Issue #21: this conversation was forked from another one. */
  forkedFrom?: { id: string; title: string };
  /** The user renamed it: Claude Code's generated title no longer replaces it. */
  titleByUser?: boolean;
  /**
   * Issue #72 D: what closing dropped (a pending wakeup, undelivered background events, stopped background tasks, notes
   * Claude had not been told yet). A continued session tells Claude with the next message, then forgets it.
   */
  carryOver?: string[];
  /** 归档时间：侧栏收进底部的“已归档”组。手动归档，或超过 14 天没交互时自动归档；有新的交互就自动取消。 */
  archivedAt?: number;
  /** 最近一次从归档里恢复的时间：自动归档从这时起重新计 14 天。 */
  restoredAt?: number;
  /**
   * Issue #84（只在侧栏列表里）：开始页发出首条消息、还在连服务器的新会话。`startError` 表示没开成：点开回到开始页，
   * 文字和附图放回输入框。
   */
  starting?: boolean;
  startError?: string;
}

export type Schedule =
  | { type: "cron"; expr: string } // local time
  | { type: "once"; at: number }; // epoch ms

export interface ScheduledTask {
  connectionId?: string; // older tasks use the default at run time
  id: string;
  title: string;
  prompt: string;
  workspace: string;
  schedule: Schedule;
  mode: Mode; // approval mode for unattended runs
  /** Issue #20: what an unattended run does with a step that needs the user. wait (default): wait, then deny; deny: deny at once. Never approves. */
  awayAction?: AwayAction;
  enabled: boolean;
  createdAt: number;
  /** Prompt author displayed in the task list. Missing = user. */
  promptBy?: "user" | "agent";
  nextRunAt?: number;
  lastRunAt?: number;
  lastStatus?: "queued" | "running" | "success" | "error" | "needs_input" | "skipped";
  lastNote?: string; // e.g. "补跑：错过了 3 次"
  lastSessionId?: string;
  /**
   * Issue #68: an automatic run whose session could not start, waiting to be tried again. `due`: the scheduled time it
   * stands for; `firstFailedAt`: when this run first failed to start (the retry window counts from it).
   */
  retry?: { at: number; attempt: number; due: number; firstFailedAt?: number; note?: string };
  workspaceError?: string; // derived locally for display; never grants permission to start
}

export interface TaskDraft {
  id?: string;
  title: string;
  prompt: string;
  workspace: string;
  schedule: Schedule;
  mode: Mode;
  awayAction?: AwayAction;
  enabled: boolean;
}

export type AwayAction = "wait" | "deny";

export interface ScheduleApproval {
  action: "create" | "update" | "delete";
  before?: ScheduledTask;
  after?: TaskDraft & { nextRunAt?: number };
}

export interface SchedulerPrefs { keepAwake: boolean }

export type ConnStatus = "idle" | "connecting" | "reconnecting" | "ready" | "busy" | "closed";

export interface SpaceActivity { id: string; count: number; waiting: number }
export interface SessionView {
  promptSuggestion?: { text: string };
  archive?: boolean;
  meta: SessionMeta | null;
  items: ChatItem[];
  status: ConnStatus;
  live: boolean; // false = a saved transcript opened read-only
  aux?: SessionAux;
  resumeAvailable?: boolean;
  autoResuming?: boolean;
  resumeOnSend?: boolean;
  memoryLow?: MemoryRequirement;
  /** Issue #84: the start page reopened for a new conversation that did not start; its message goes back in the box. */
  startRestore?: StartRestore;
}

/** A background command or monitor of a conversation (SessionAux.tasks). */
export interface TaskRecord {
  id: string; kind: "bash" | "monitor"; command: string; description?: string; status: "running" | "exited" | "stopped"; code?: number | null; startedAt: number; endedAt?: number; events?: number;
  /**
   * Issue #87: kept in the conversation's record. `key` tells it apart from a later task with the same ID (a continued
   * conversation numbers from bg1 again); `tail` is the end of its output as read when it ended; `previous`: from an
   * earlier connection (nothing to stop or read any more); `unknown`: it was still running when the conversation closed.
   */
  key?: string; tail?: string; previous?: boolean; unknown?: boolean;
}

export interface StartRestore { key: string; workspace: string; text: string; images: Uint8Array[]; error: string }

/** A file shown through the private preview protocol (main/file-preview.ts). */
export interface FilePreview { kind: "image" | "pdf" | "html"; url: string; mime: string; path: string; size: number }
/**
 * The text and tables of a Word, Excel or PowerPoint file as Markdown (main/document-preview.ts): what read_file
 * extracts, escaped for display. `count` is sheets, slides, or the page count Word last saved.
 */
export interface DocumentPreview { kind: "docx" | "xlsx" | "pptx"; path: string; size: number; content: string; count?: number; truncated: boolean }
export interface FileChange { path: string; absolutePath: string; diff: string; undoId?: string }
export interface WorkspaceFile { path: string; absolutePath: string; content: string; truncated: boolean }
export interface SavedSession {
  connectionId?: string;
  meta: SessionMeta; items: ChatItem[]; todos?: TodoItem[]; changes?: FileChange[];
  /** Issue #87: its background commands and monitors, with the end of their output. */
  tasks?: TaskRecord[];
  // Main-process-only credentials, never included in SessionView or SessionMeta.
  resume?: { sessionId: string; secret: string; serverUrl: string };
}

export type Decision = "allow" | "deny" | "always";

/** Issue #20: what the file-link menu does. None of them runs a file or approves anything. */
export type FileAction = "editor" | "finder" | "copy";

/** Events pushed from main to renderer. */
export type MainEvent =
  | { type: "mobile_status"; status: MobileStatus }
  | { type: "prompt_suggestion"; text: string; localId: string }
  | { type: "view"; view: SessionView }
  | { type: "connection_restored" }
  | { type: "link_notice"; message: string }
  | { type: "state_warning"; message: string }
  | { type: "item"; item: ChatItem }
  // Issue #19: a status change carries the header data, not the whole transcript again.
  | { type: "status"; status: ConnStatus; meta?: SessionMeta; live?: boolean }
  | { type: "sessions"; sessions: SessionMeta[]; activity: SpaceActivity[] }
  | { type: "settings"; settings: Settings }
  | { type: "remote_state"; state: RemoteState }
  | { type: "tasks"; tasks: ScheduledTask[]; prefs: SchedulerPrefs }
  | { type: "aux"; aux: SessionAux }
  | { type: "update_status"; status: UpdateStatus }
  // The embedded terminal (the user's own shell in the session's folder): output and exit.
  | { type: "terminal_data"; id: string; data: string }
  | { type: "terminal_exit"; id: string; exitCode: number };

/** Issue #15: the self-update as the settings window and the line under the sidebar show it. */
export type UpdateProgress =
  | { phase: "checking" }
  | { phase: "downloading"; version: string; received: number; total: number }
  | { phase: "verifying"; version: string };

export interface UpdateStatus {
  release: number;
  version: string;
  /** What a release's rollout list names to offer it to this computer. */
  deviceId: string;
  /** False when this app cannot update itself (reason says why: a dev build, no update source, a read-only place). */
  available: boolean;
  reason?: string;
  /** Automatic checks (manual checks work either way). */
  enabled: boolean;
  checking: boolean;
  /** While checking: which step it is on, so the window can show that something is happening (and how far a download is). */
  progress?: UpdateProgress;
  lastCheck?: { at: number; result: string; text: string; error?: string };
  /** What happens when the app quits. */
  pending?: { kind: "update"; release: number; version: string };
  /** Quiet one-line notices not yet dismissed ("已更新至 Y", daily failure or expiry lines). */
  notices: string[];
}

export interface FeedbackDraft {
  type: "bug" | "suggestion";
  title: string;
  description: string;
  includeDiagnostics: boolean;
}

/** The API the preload script exposes as window.heyclaude. */
export interface Bridge {
  mobileStatus(): Promise<MobileStatus>;
  setMobileEnabled(enabled: boolean): Promise<void>;
  /** One of MOBILE_IDLE_HOURS; anything else is refused. */
  setMobileIdleHours(hours: number): Promise<void>;
  mobilePairing(host?: string): Promise<{ url: string; qrDataUrl: string; expiresAt: number }>;
  revokeMobileDevice(deviceId: string): Promise<void>;
  feedbackDiagnostics(): Promise<string>;
  openFeedback(draft: FeedbackDraft): Promise<void>;
  copyFeedback(draft: FeedbackDraft): Promise<void>;
  getSettings(): Promise<Settings>;
  takeStateWarnings(): Promise<string[]>;
  saveSettings(patch: SettingsPatch): Promise<Settings>;
  sharedSshHosts(hosts: string[]): Promise<string[][]>;
  remoteAliases(): Promise<string[]>;
  connectServer(id: string): Promise<RemoteState>;
  remoteState(id: string): Promise<RemoteState>;
  authStatus(id: string): Promise<RemoteAuthStatus>;
  authLogin(id: string): Promise<void>;
  authCode(id: string, code: string): Promise<void>;
  authLogout(id: string): Promise<void>;
  /** Issue #72 F: stop a Claude login in progress. */
  authCancel(id: string): Promise<void>;
  restartService(id: string): Promise<RemoteState>;
  pickWorkspace(): Promise<string | null>;
  showStart(): Promise<void>;
  newSession(workspace: string, connectionId: string, first?: FirstMessage): Promise<void>;
  spaceActivity(): Promise<SpaceActivity[]>;
  openAttention(owner: string): Promise<void>;
  archivedSessions(): Promise<Array<{ owner: string; meta: SessionMeta }>>;
  openArchive(owner: string, id: string): Promise<void>;
  openSession(id: string): Promise<void>;
  /** Issue #84: forget a new conversation that did not start (its sidebar entry and message). */
  discardStart(key: string): Promise<void>;
  /** Issue #93: queue a message for after the running turn; take one back or put it into the running turn; continue or clear a paused queue. */
  queueNext(text: string, images: Uint8Array[] | undefined, localId?: string): Promise<void>;
  withdrawNext(localId: string, id: string): Promise<{ text: string; images: Uint8Array[] } | undefined>;
  resumeNext(localId: string): Promise<void>;
  insertNext(localId: string, id: string): Promise<void>;
  clearNext(localId: string): Promise<void>;
  retrySession(owner: string): Promise<void>;
  disconnectSession(id: string, owner: string): Promise<void>;
  cancelAutoResume(): Promise<void>;
  continueSession(id: string, origin?: string): Promise<void>;
  networkOnline(): Promise<void>;
  /** Issue #22: show the folder of connection.log (SSH steps and session connections) in Finder. */
  openLogFolder(owner?: string): Promise<string>;
  testDropConnection(): Promise<void>;
  listSessions(): Promise<SessionMeta[]>;
  getView(): Promise<SessionView>;
  renameSession(id: string, title: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
  /** 归档或取消归档当前服务器的会话；归档时跳过运行中、等你回复和有后台任务的。返回实际改了几个。 */
  archiveSessions(ids: string[], archived: boolean): Promise<{ changed: number; skipped: number }>;
  listWorkspaceFiles(sessionId: string): Promise<string[]>;
  readWorkspaceFile(sessionId: string, path: string): Promise<WorkspaceFile>;
  /** File preview: a one-file URL for an image, PDF or HTML page in the workspace (checked by the main process). */
  previewWorkspaceFile(sessionId: string, path: string): Promise<FilePreview>;
  /** File preview: the extracted text of a .docx, .xlsx or .pptx file in the workspace (checked by the main process). */
  previewWorkspaceDocument(sessionId: string, path: string): Promise<DocumentPreview>;
  resolveWorkspacePath(target: FilesTarget, path: string): Promise<string>;
  droppedFilePath(file: File): string;
  /** Copies files and folders dropped from outside the workspace into it; returns their workspace paths. */
  importToWorkspace(target: FilesTarget, paths: string[]): Promise<string[]>;
  /** "添加文件…": opens the system's file dialog in the main process; null when the user cancelled. */
  pickFiles(sessionId: string): Promise<PickedFiles | null>;
  listChanges(sessionId: string): Promise<FileChange[]>;
  taskOutput(sessionId: string, taskId: string): Promise<string>;
  /** Issue #20: the unsent text of a session's composer, kept on this computer only. */
  getDraft(sessionId: string): Promise<string>;
  saveDraft(sessionId: string, text: string, owner?: string): Promise<void>;
  /** Issue #83: the images of a composer's draft. */
  getDraftImages(sessionId: string): Promise<Uint8Array[]>;
  saveDraftImages(sessionId: string, images: Uint8Array[], owner?: string): Promise<void>;
  /** Issue #20: open a workspace file in an editor, show it in Finder, or copy its path. Checked against the workspace first. */
  fileAction(sessionId: string, path: string, action: FileAction, line?: number): Promise<string | undefined>;
  /** The embedded terminal: a shell in the session's working folder (its worktree when it is in one). */
  terminalOpen(sessionId: string, cols: number, rows: number): Promise<{ id: string; cwd: string }>;
  terminalInput(id: string, data: string): Promise<void>;
  terminalResize(id: string, cols: number, rows: number): Promise<void>;
  terminalScrollback(id: string): Promise<string | undefined>;
  terminalClose(id: string): Promise<void>;
  /** Issue #20: save a session as Markdown (asks where). Resolves to the file written, or null if cancelled. */
  exportSession(sessionId: string): Promise<string | null>;
  /** images (issue #21): bytes the user pasted or dropped; the main process checks them again. */
  send(text: string, images?: Uint8Array[], localId?: string, nextStepId?: string): Promise<void>;
  /** Issue #21: check pasted or dropped bytes before showing them in the composer: an image's type and size, or an error. */
  inspectImage(bytes: Uint8Array): Promise<ImageMeta & { bytes: number }>;
  /** Issue #21: start a new conversation from part of this one; edit also puts the message back in the new composer. */
  forkSession(sessionId: string, messageId: string, kind: ForkKind, origin?: string): Promise<{ droppedImages: number }>;
  /** Issue #17: resend a message the server did not confirm, or send again one an interrupt cancelled. */
  resendMessage(messageId: string): Promise<void>;
  /** Issue #17: the fixed “继续” request after an interrupted or failed turn. */
  cancelQueued(localId: string, ticket: string): Promise<{ text: string; droppedImages: boolean } | undefined>;
  continueTurn(): Promise<void>;
  interrupt(): Promise<void>;
  /** `/btw`: closes the session's side-question card (and cancels the question if it is still being answered). */
  dismissSideQuestion(localId?: string): Promise<void>;
  /** Issue #20: stop one running foreground command of the current session; the turn goes on. Not an approval. */
  stopCommand(toolId: string): Promise<void>;
  /** Local UI: the picture of a preview or window screenshot call of the conversation on screen, as a data URL (memory only). */
  toolImage(toolId: string): Promise<string | undefined>;
  /** Local UI: bring the conversation's preview window to the front, or close it (the user's own actions). */
  previewShow(sessionId?: string): Promise<void>;
  previewClose(sessionId?: string): Promise<void>;
  /** Issue #18: manual compaction, between turns. */
  compact(): Promise<void>;
  /** Issue #18: switch model and/or effort between turns (effort null = the model's default). */
  setModel(choice: { model?: string; effort?: EffortLevel | null }): Promise<void>;
  decidePeerMessage(id: string, decision: HeldDecision, localId: string): Promise<void>;
  decide(toolId: string, decision: Decision, localId?: string): Promise<void>;
  answer(toolId: string, answers: QuestionAnswer[], localId?: string): Promise<void>;
  skipQuestion(toolId: string, localId?: string): Promise<void>;
  reviewPlan(toolId: string, approved: boolean, comment?: string, localId?: string): Promise<void>;
  setMode(mode: Mode): Promise<void>;
  /** Issue #72 E: `{ changedSince: true }` when the file changed after that call and `force` was not set; nothing was undone. */
  undo(toolId: string, sessionId?: string, force?: boolean): Promise<{ changedSince?: boolean } | undefined | void>;
  stopTask(taskId: string, sessionId?: string): Promise<void>;
  wakeNow(sessionId?: string): Promise<void>;
  cancelWakeup(sessionId?: string): Promise<void>;
  listTasks(): Promise<{ tasks: ScheduledTask[]; prefs: SchedulerPrefs }>;
  saveTask(draft: TaskDraft): Promise<ScheduledTask>;
  deleteTask(id: string): Promise<void>;
  runTaskNow(id: string): Promise<void>;
  setSchedulerPrefs(prefs: Partial<SchedulerPrefs>): Promise<SchedulerPrefs>;
  describeSchedule(s: Schedule): Promise<{ text: string; next?: number; error?: string }>;
  // Issue #15: the self-update. Only the app's own window can call these; nothing else in the app reaches the updater.
  updateStatus(): Promise<UpdateStatus>;
  setAutoUpdate(enabled: boolean): Promise<UpdateStatus>;
  checkForUpdate(): Promise<UpdateStatus>;
  cancelPendingUpdate(): Promise<UpdateStatus>;
  dismissUpdateNotices(): Promise<void>;
  /** Quit and start again, so a staged update takes effect now. */
  restartToUpdate(): Promise<void>;
  onEvent(cb: (e: MainEvent) => void): () => void;
}
