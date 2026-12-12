// 手机网页和电脑端手机网关之间的协议（docs/mobile-protocol.md）。两边都只从这里取类型；改动要同时改文档并升 MOBILE_PROTOCOL。
import type { ChatItem, ConnStatus, Decision, EffortLevel, Mode, QuestionAnswer, SessionAux, SessionMeta } from "./types";

export const MOBILE_PROTOCOL = 1;

/** 网关接受的单个 WebSocket 帧上限（含 base64 图片）。 */
export const MOBILE_MAX_FRAME_BYTES = 24 * 1024 * 1024;

// ---------------------------------------------------------------- 配对（HTTP）

/** POST /api/pair 的请求体。code 来自二维码地址的 #pair=…，一次有效、2 分钟过期。 */
export interface PairRequest { code: string; name: string }
export interface PairResponse { deviceId: string; token: string; desktop: DesktopInfo }

export interface DesktopInfo { name: string; appVersion: string; protocol: number }

// ---------------------------------------------------------------- 会话标识

/**
 * 手机用来指代一个会话的键：在线会话用 meta.localId（连上服务器后 meta.id 会变，localId 不变），
 * 只有保存记录的会话用 meta.id。网关两者都认。继续一个保存的会话后键会变，以返回的快照为准。
 */
export type SessionKey = string;

export interface MobileServer { id: string; name: string }

/** 列表里的一行：SessionMeta 加上它属于哪台服务器和用哪个键打开。 */
export interface SessionSummary extends SessionMeta { key: SessionKey; serverId: string }

/** 打开会话时的完整状态。之后的变化靠 session.* 事件增量送达，收到 session.snapshot 时整个替换。 */
export interface SessionSnapshot {
  key: SessionKey;
  serverId: string;
  meta: SessionMeta;
  items: ChatItem[];
  status: ConnStatus;
  /** false：只是保存记录，发消息前要先 session.resume。 */
  live: boolean;
  aux: SessionAux;
  /** 只对保存记录有意义：服务器上的记录还在，可以继续。undefined 表示还在检查。 */
  resumable?: boolean;
  /** 保存记录不能继续的原因（中文，直接显示）。 */
  notResumableReason?: string;
}

/** 手机发来的图片：base64，不带 data: 前缀。网关会像电脑端粘贴图片一样重新检查格式、大小和张数。 */
export interface MobileImage { data: string }

// ---------------------------------------------------------------- 调用

export interface MobileMethods {
  "sessions.list": { params: Record<string, never>; result: { servers: MobileServer[]; sessions: SessionSummary[] } };
  /** 打开并开始关注这个会话；一个连接同时只关注一个，打开新的会自动取消旧的。 */
  "session.open": { params: { key: SessionKey }; result: SessionSnapshot };
  "session.unwatch": { params: Record<string, never>; result: void };
  /** 继续一个保存的会话（重新连上服务器），返回在线后的快照并关注它。 */
  "session.resume": { params: { key: SessionKey }; result: SessionSnapshot };
  /** 在某台服务器、某个最近用过的文件夹里新建会话并发出第一条消息，返回快照并关注它。 */
  "session.create": { params: { serverId: string; workspace: string; text: string; mode: Exclude<Mode, "bypass">; model: string; effort: EffortLevel | null }; result: SessionSnapshot };
  /** 最近用过的文件夹（电脑上的绝对路径，新的在前）。手机不能输入任意路径。 */
  "workspaces.recent": { params: { serverId: string }; result: { workspaces: string[] } };

  /** text 以 `/btw ` 开头时和电脑端一样走旁路快问。nextStepId：点了 Claude 建议的下一步。 */
  "session.send": { params: { key: SessionKey; text: string; images?: MobileImage[]; nextStepId?: string }; result: void };
  "session.interrupt": { params: { key: SessionKey }; result: void };
  "session.continueTurn": { params: { key: SessionKey }; result: void };
  "session.compact": { params: { key: SessionKey }; result: void };
  /** 撤回排队中的消息；返回被撤回的文字，手机放回输入框。 */
  "session.cancelQueued": { params: { key: SessionKey; ticket: string }; result: { text?: string } | undefined };
  "session.dismissSide": { params: { key: SessionKey }; result: void };

  "session.decide": { params: { key: SessionKey; toolId: string; decision: Decision }; result: void };
  "session.answer": { params: { key: SessionKey; toolId: string; answers: QuestionAnswer[] }; result: void };
  "session.skipQuestion": { params: { key: SessionKey; toolId: string }; result: void };
  "session.reviewPlan": { params: { key: SessionKey; toolId: string; approved: boolean; comment?: string }; result: void };

  /** 手机不能切到 bypass（见文档“安全”）。 */
  "session.setMode": { params: { key: SessionKey; mode: Exclude<Mode, "bypass"> }; result: void };
  "session.setModel": { params: { key: SessionKey; model?: string; effort?: EffortLevel | null }; result: void };

  "session.stopCommand": { params: { key: SessionKey; toolId: string }; result: void };
  "session.taskOutput": { params: { key: SessionKey; taskId: string }; result: { output: string } };
  "session.stopTask": { params: { key: SessionKey; taskId: string }; result: void };
  "session.wakeNow": { params: { key: SessionKey }; result: void };
  "session.cancelWakeup": { params: { key: SessionKey }; result: void };
}
export type MobileMethod = keyof MobileMethods;

export type MobileErrorCode =
  | "bad_request"   // 参数不对
  | "not_found"     // 没有这个会话、服务器或工具调用
  | "not_live"      // 会话不在线：先 session.resume
  | "changed"       // 会话或待确认的操作已经变了（比如电脑上已经批准），重新看一眼
  | "forbidden"     // 手机不允许做的事
  | "failed";       // 其他失败；message 是给人看的中文

export interface MobileError { code: MobileErrorCode; message: string }

// ---------------------------------------------------------------- 帧

/** 手机 → 电脑 */
export type PhoneFrame =
  | { type: "auth"; deviceId: string; token: string; protocol: number }
  | { [M in MobileMethod]: { type: "call"; id: number; method: M; params: MobileMethods[M]["params"] } }[MobileMethod];

/** 电脑 → 手机 */
export type DesktopFrame =
  | { type: "ready"; desktop: DesktopInfo; servers: MobileServer[]; sessions: SessionSummary[] }
  | { type: "result"; id: number; ok: true; value?: unknown }
  | { type: "result"; id: number; ok: false; error: MobileError }
  | { type: "event"; event: MobileEvent }
  | { type: "tick" };

export type MobileEvent =
  /** 任何服务器的会话列表变了（合并 300ms 内的变化）。总是整张表。 */
  | { type: "sessions"; servers: MobileServer[]; sessions: SessionSummary[] }
  // 以下只发给正在关注这个会话的连接。
  | { type: "session.item"; key: SessionKey; item: ChatItem }
  | { type: "session.status"; key: SessionKey; status: ConnStatus; meta: SessionMeta; live: boolean }
  | { type: "session.aux"; key: SessionKey; aux: SessionAux }
  | { type: "session.snapshot"; snapshot: SessionSnapshot }
  | { type: "session.prompt_suggestion"; key: SessionKey; text: string }
  /** 这台设备被撤销了；随后连接以 4401 关闭，手机应清掉令牌、回到“请扫码配对”。 */
  | { type: "revoked" };

/** WebSocket 关闭码 */
export const MOBILE_CLOSE = {
  /** 5 秒内没收到 auth，或第一帧不是 auth */
  authTimeout: 4400,
  /** 令牌不对或设备已撤销 */
  unauthorized: 4401,
  /** 协议版本不一致：手机该刷新页面（页面由电脑端发，刷新就是新版） */
  protocol: 4426,
  /** 电脑端关掉了手机访问 */
  disabled: 4403,
} as const;
