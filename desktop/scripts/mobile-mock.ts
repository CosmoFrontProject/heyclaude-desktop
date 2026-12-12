// 手机访问的模拟网关（docs/mobile-protocol.md）：完整协议 + 假数据，给手机网页开发用。不连任何服务器，不碰真实会话。
//
//   cd desktop && npx tsx scripts/mobile-mock.ts [--port 8790] [--host 0.0.0.0] [--static out/renderer] [--dev-origin http://192.168.1.5:5173]
//
// 启动时打印配对地址。调试接口（只接受本机回环地址的请求）：
//   curl -X POST localhost:8790/debug/pair      新配对码
//   curl -X POST localhost:8790/debug/approve   模拟“电脑上已经批准”所有等待中的操作
//   curl -X POST localhost:8790/debug/revoke    撤销所有设备
//   curl -X POST localhost:8790/debug/disable   模拟电脑端关掉手机访问（4403 断开所有连接）
//
// 发消息时，文字里带这些词会触发对应的情形：命令/批准 → 等待批准的命令；提问 → 提问卡片；计划 → 计划审阅；
// 公式/图 → 带公式和流程图的回复；下一步 → Claude 建议的下一步；慢 → 很长的流式回复。`/btw 问题` 走旁路快问。
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { ChatItem, ConnStatus, Mode, SessionAux, SessionMeta, ToolItem } from "../src/shared/types";
import {
  MOBILE_CLOSE, MOBILE_MAX_FRAME_BYTES, MOBILE_PROTOCOL,
  type DesktopFrame, type DesktopInfo, type MobileError, type MobileEvent, type MobileMethods, type MobileServer,
  type SessionSnapshot, type SessionSummary,
} from "../src/shared/mobile-protocol";

// ---------------------------------------------------------------- 参数

const argv = process.argv.slice(2);
const arg = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const args = (name: string) => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] ? [argv[i + 1]] : []));
const PORT = Number(arg("port") ?? 8790);
const HOST = arg("host") ?? "0.0.0.0";
const STATIC = arg("static") ? path.resolve(arg("static")!) : undefined;
const DEV_ORIGINS = args("dev-origin");
const DESKTOP: DesktopInfo = { name: `${os.hostname()}（模拟）`, appVersion: "0.0.0-mock", protocol: MOBILE_PROTOCOL };

// ---------------------------------------------------------------- 设备（存在临时目录，重启模拟网关不用重新配对）

interface Device { deviceId: string; name: string; tokenHash: string; createdAt: number; lastSeenAt?: number }
const deviceFile = path.join(os.tmpdir(), "heyclaude-mobile-mock-devices.json");
let devices: Device[] = (() => { try { return JSON.parse(fs.readFileSync(deviceFile, "utf8")); } catch { return []; } })();
const saveDevices = () => fs.writeFileSync(deviceFile, JSON.stringify(devices, null, 2));
const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const random = (bytes: number) => crypto.randomBytes(bytes).toString("base64url");

let pair = { code: random(16), expires: Date.now() + 2 * 60_000 };
function newPairCode() { pair = { code: random(16), expires: Date.now() + 2 * 60_000 }; printPair(); }

function lanAddresses(): string[] {
  return Object.values(os.networkInterfaces()).flat()
    .filter((a): a is os.NetworkInterfaceInfo => !!a && a.family === "IPv4" && !a.internal).map((a) => a.address);
}
function printPair() {
  const hosts = [`${os.hostname().replace(/\.local$/, "")}.local`, ...lanAddresses(), "localhost"];
  console.log(`\n配对码（2 分钟内有效，一次有效）。用手机打开其中一个能通的地址：`);
  for (const h of hosts) console.log(`  http://${h}:${PORT}/#pair=${pair.code}`);
  if (DEV_ORIGINS.length) console.log(`用 Vite 开发服务器时，把上面的 http://<地址>:${PORT} 换成 ${DEV_ORIGINS.join(" 或 ")}`);
}

// ---------------------------------------------------------------- Host / Origin 检查（和真网关一样严格，早点暴露问题）

function allowedHostnames(): Set<string> {
  const names = ["localhost", "127.0.0.1", `${os.hostname().replace(/\.local$/, "")}.local`, ...lanAddresses()];
  for (const o of DEV_ORIGINS) { try { names.push(new URL(o).hostname); } catch { /* ignore */ } }
  return new Set(names.map((n) => n.toLowerCase()));
}
function hostOk(req: http.IncomingMessage) {
  const host = req.headers.host;
  if (!host) return false;
  try { return allowedHostnames().has(new URL(`http://${host}`).hostname.toLowerCase()); } catch { return false; }
}
function originOk(req: http.IncomingMessage) {
  const origin = req.headers.origin;
  return !!origin && (origin === `http://${req.headers.host}` || DEV_ORIGINS.includes(origin));
}
const isLoopback = (req: http.IncomingMessage) => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");

// ---------------------------------------------------------------- 假数据

const servers: MobileServer[] = [{ id: "srv-home", name: "家里的服务器" }, { id: "srv-work", name: "公司服务器" }];
const recent: Record<string, string[]> = {
  "srv-home": ["/Users/demo/projects/heyclaude", "/Users/demo/notes", "/Users/demo/projects/blog"],
  "srv-work": ["/Users/demo/work/billing-service"],
};

interface Sess {
  key: string; serverId: string; meta: SessionMeta; items: ChatItem[]; status: ConnStatus; live: boolean; aux: SessionAux;
  resumable?: boolean; notResumableReason?: string; timers: Set<NodeJS.Timeout>;
  /** 等某个工具调用被处理后继续做的事 */
  pending?: { toolId: string; then: (outcome: "allow" | "deny" | string) => void };
  /** 已经做了决定、还在“运行”的工具调用 */
  running?: string;
}
let seq = 0;
const nid = (p: string) => `${p}-${Date.now().toString(36)}-${(++seq).toString(36)}`;
const now = () => Date.now();
const models = [
  { id: "opus", name: "Opus", efforts: ["low", "medium", "high", "xhigh", "max"] as const },
  { id: "sonnet", name: "Sonnet", efforts: ["low", "medium", "high"] as const },
];
const baseAux = (mode: Mode = "ask"): SessionAux => ({
  tasks: [], mode, images: true, queueMessages: true, canCompact: true, sideQuestion: true,
  model: { model: "opus", effort: "high", models: models.map((m) => ({ ...m, efforts: [...m.efforts] })), canSwitch: true },
  context: { usedTokens: 41_000, maxTokens: 200_000 },
});
function makeSession(serverId: string, title: string, workspace: string, live: boolean, items: ChatItem[], extra: Partial<Sess> = {}): Sess {
  const localId = nid("local");
  const id = live ? nid("srv") : nid("saved");
  const t = now() - Math.floor(Math.random() * 3_600_000);
  const s: Sess = {
    key: live ? localId : id, serverId, live, items, status: live ? "ready" : "closed", aux: baseAux(), timers: new Set(),
    meta: { id, localId: live ? localId : undefined, title, workspace, model: "opus", createdAt: t - 600_000, updatedAt: t, connectionId: serverId, connectionName: servers.find((x) => x.id === serverId)!.name },
    ...extra,
  };
  return s;
}

const sampleMd = [
  "改好了。主要动了两处：",
  "",
  "1. `parseConfig` 现在会跳过空行；",
  "2. 超时从 **5 秒** 改成 **15 秒**。",
  "",
  "```ts",
  "export function parseConfig(text: string) {",
  "  return text.split(\"\\n\").filter((l) => l.trim()).map(parseLine);",
  "}",
  "```",
  "",
  "| 文件 | 改动 |",
  "|---|---|",
  "| `src/config.ts` | +6 −2 |",
  "| `test/config.test.ts` | +18 |",
].join("\n");
const mathMd = "面积公式：\n\n$$\nA = \\pi r^2\n$$\n\n流程：\n\n```mermaid\nflowchart LR\n  手机 --> 网关 --> 会话\n  会话 --> 服务器\n```";

const sessions: Sess[] = [];
{
  const t = now();
  const editTool: ToolItem = { kind: "tool", id: nid("tool"), name: "edit_file", input: { path: "src/config.ts" }, status: "done", decidedBy: "rule", result: "已修改", diff: "--- a/src/config.ts\n+++ b/src/config.ts\n@@ -1,3 +1,3 @@\n-const TIMEOUT = 5000;\n+const TIMEOUT = 15000;\n", changedPath: "src/config.ts", startedAt: t - 9000, endedAt: t - 8800, at: t - 9000 };
  sessions.push(makeSession("srv-home", "修配置解析的 bug", recent["srv-home"][0], true, [
    { kind: "user", id: nid("u"), text: "配置文件有空行就报错，帮我修一下，顺便把超时改长点", delivery: "delivered", at: t - 10_000 },
    { kind: "tool", id: nid("tool"), name: "read_file", input: { path: "src/config.ts" }, status: "done", decidedBy: "readonly", result: "…", at: t - 9500 },
    editTool,
    { kind: "assistant", id: nid("a"), text: sampleMd, at: t - 8000 },
    { kind: "turn", id: nid("turn"), subtype: "success", costUsd: 0.0412, durationMs: 9100, turns: 3, at: t - 7900 },
  ]));
  const waiting = makeSession("srv-home", "跑一下测试", recent["srv-home"][0], true, [
    { kind: "user", id: nid("u"), text: "把测试全跑一遍", delivery: "delivered", at: t - 60_000 },
    { kind: "tool", id: nid("tool"), name: "bash", input: { command: "npm test", description: "运行全部测试" }, status: "awaiting", reason: "需要你确认才能运行命令", at: t - 58_000 },
  ]);
  waiting.status = "busy"; waiting.aux.turnStartedAt = t - 60_000;
  const waitingTool = waiting.items[1].id;
  waiting.pending = { toolId: waitingTool, then: (o) => {
    if (o !== "allow" && o !== "always") { stream(waiting, "好的，不跑了。", () => endTurn(waiting, t - 60_000)); return; }
    later(waiting, 1200, () => {
      finishTool(waiting, "Tests: 128 passed, 0 failed");
      stream(waiting, "128 个测试全部通过。", () => endTurn(waiting, t - 60_000));
    });
  } };
  sessions.push(waiting);
  sessions.push(makeSession("srv-home", "公式和流程图示例", recent["srv-home"][1], true, [
    { kind: "user", id: nid("u"), text: "画个图、写个公式", delivery: "delivered", at: t - 200_000 },
    { kind: "assistant", id: nid("a"), text: mathMd, at: t - 199_000 },
    { kind: "turn", id: nid("turn"), subtype: "success", costUsd: 0.008, at: t - 198_000 },
  ]));
  sessions.push(makeSession("srv-work", "账单服务重构（昨天）", recent["srv-work"][0], false, [
    { kind: "user", id: nid("u"), text: "把 invoice 模块拆一下", at: t - 86_400_000 },
    { kind: "assistant", id: nid("a"), text: "拆成了 `invoice/create.ts` 和 `invoice/send.ts`。", at: t - 86_390_000 },
  ], { resumable: undefined }));
  sessions.push(makeSession("srv-work", "很久以前的会话", recent["srv-work"][0], false, [
    { kind: "user", id: nid("u"), text: "老问题", at: t - 40 * 86_400_000 },
    { kind: "assistant", id: nid("a"), text: "老回答", at: t - 40 * 86_400_000 + 1000 },
  ], { resumable: false, notResumableReason: "服务器上的会话记录已经过期，只能查看历史记录" }));
}

const find = (key: string) => sessions.find((s) => s.key === key || s.meta.id === key || s.meta.localId === key);
const needsInput = (s: Sess) => s.items.some((i) => i.kind === "tool" && i.status === "awaiting");
function summaries(): SessionSummary[] {
  return sessions.map((s): SessionSummary => ({
    ...s.meta, key: s.key, serverId: s.serverId, online: s.live && (s.status === "ready" || s.status === "busy"),
    running: s.status === "busy", needsInput: needsInput(s) || undefined,
  })).sort((a, b) => Number(!!b.needsInput) - Number(!!a.needsInput) || b.updatedAt - a.updatedAt);
}
const snapshot = (s: Sess): SessionSnapshot => ({
  key: s.key, serverId: s.serverId, meta: { ...s.meta }, items: s.items, status: s.status, live: s.live, aux: s.aux,
  ...(s.live ? {} : { resumable: s.resumable, ...(s.notResumableReason ? { notResumableReason: s.notResumableReason } : {}) }),
});

// ---------------------------------------------------------------- 连接和推送

interface Client { ws: WebSocket; deviceId?: string; watching?: string; lastFrame: number }
const clients = new Set<Client>();
const send = (c: Client, f: DesktopFrame) => { if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(f)); };
const authed = () => [...clients].filter((c) => c.deviceId);
let listTimer: NodeJS.Timeout | undefined;
function sessionsChanged() {
  listTimer ??= setTimeout(() => {
    listTimer = undefined;
    for (const c of authed()) send(c, { type: "event", event: { type: "sessions", servers, sessions: summaries() } });
  }, 300);
}
function toWatchers(s: Sess, event: MobileEvent) { for (const c of authed()) if (c.watching === s.key) send(c, { type: "event", event }); }
function putItem(s: Sess, item: ChatItem) {
  item.at ??= now();
  const i = s.items.findIndex((x) => x.id === item.id);
  if (i >= 0) s.items[i] = item; else s.items.push(item);
  s.meta.updatedAt = now();
  toWatchers(s, { type: "session.item", key: s.key, item });
  sessionsChanged();
}
function setStatus(s: Sess, status: ConnStatus) {
  s.status = status;
  if (status === "busy") s.aux.turnStartedAt ??= now(); else if (status === "ready") delete s.aux.turnStartedAt;
  toWatchers(s, { type: "session.status", key: s.key, status, meta: { ...s.meta }, live: s.live });
  sessionsChanged();
}
const pushAux = (s: Sess) => toWatchers(s, { type: "session.aux", key: s.key, aux: s.aux });
function later(s: Sess, ms: number, fn: () => void) {
  const t = setTimeout(() => { s.timers.delete(t); fn(); }, ms);
  s.timers.add(t);
}

// ---------------------------------------------------------------- Claude 的假行为

function stream(s: Sess, text: string, done: () => void, speed = 14) {
  const item = { kind: "assistant" as const, id: nid("a"), text: "", at: now() };
  let pos = 0;
  const tick = () => {
    pos = Math.min(text.length, pos + speed);
    putItem(s, { ...item, text: text.slice(0, pos) });
    if (pos < text.length) later(s, 60, tick); else done();
  };
  later(s, 300, tick);
}
function endTurn(s: Sess, started: number, subtype = "success") {
  putItem(s, { kind: "turn", id: nid("turn"), subtype, costUsd: subtype === "success" ? Math.round(Math.random() * 500) / 10_000 : undefined, durationMs: now() - started, turns: 1 });
  setStatus(s, "ready");
  if (subtype === "success") toWatchers(s, { type: "session.prompt_suggestion", key: s.key, text: "再跑一遍测试" });
}
function awaitTool(s: Sess, tool: Omit<ToolItem, "kind" | "id" | "status">, then: (outcome: string) => void) {
  const item: ToolItem = { kind: "tool", id: nid("tool"), status: "awaiting", ...tool };
  putItem(s, item);
  s.pending = { toolId: item.id, then };
}

function reply(s: Sess, text: string) {
  const started = now();
  setStatus(s, "busy");
  if (/命令|批准/.test(text)) {
    stream(s, "我先看看目录里有什么。", () => awaitTool(s, { name: "bash", input: { command: "ls -la", description: "列出文件" }, reason: "需要你确认才能运行命令" }, (o) => {
      if (o !== "allow" && o !== "always") { stream(s, "好的，不运行了。", () => endTurn(s, started)); return; }
      finishTool(s, "total 24\ndrwxr-xr-x  5 demo  staff  160 Nov 28 10:00 .\n-rw-r--r--  1 demo  staff  512 Nov 28 10:00 package.json");
      stream(s, "目录里有 `package.json`，看起来是个 Node 项目。", () => endTurn(s, started));
    }));
    return;
  }
  if (/提问/.test(text)) {
    awaitTool(s, { name: "ask_user", input: { questions: [{ question: "用哪种数据库？", header: "数据库", options: [{ label: "SQLite（推荐）", description: "单文件，最省事" }, { label: "PostgreSQL", description: "功能全，要单独部署" }] }] } }, (o) => {
      finishTool(s, `用户选择：${o}`);
      stream(s, "好，就按你选的来。", () => endTurn(s, started));
    });
    return;
  }
  if (/计划/.test(text)) {
    awaitTool(s, { name: "exit_plan_mode", input: { plan: "## 计划\n\n1. 读现有代码\n2. 写测试\n3. 改实现\n4. 跑全部测试" } }, (o) => {
      finishTool(s, o === "allow" ? "计划已批准" : `计划被退回：${o}`);
      stream(s, o === "allow" ? "开始按计划做。" : "收到，我改一下计划。", () => endTurn(s, started));
    });
    return;
  }
  if (/公式|图/.test(text)) { stream(s, mathMd, () => endTurn(s, started)); return; }
  if (/下一步/.test(text)) {
    stream(s, "做完了。", () => {
      putItem(s, { kind: "next_step", id: nid("next"), recap: "配置解析已修好，测试全部通过。", ask: "要提交吗？", actions: [{ label: "提交" }, { label: "先不提交" }] });
      endTurn(s, started);
    });
    return;
  }
  const long = /慢/.test(text) ? Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 段：这是一段用来测试长回复滚动的文字。`).join("\n\n") : "";
  stream(s, long || `收到：「${text.slice(0, 80)}」\n\n${sampleMd}`, () => endTurn(s, started));
}
function finishTool(s: Sess, result: string) {
  const tool = s.items.find((i): i is ToolItem => i.kind === "tool" && i.id === s.running);
  s.running = undefined;
  if (tool) putItem(s, { ...tool, status: "done", decidedBy: "user", result, startedAt: now(), endedAt: now() + 50 });
}
function resolvePending(s: Sess, toolId: string, outcome: string, status: ToolItem["status"] = "running") {
  if (!s.pending || s.pending.toolId !== toolId) throw err("changed", "这个操作已经处理过了（可能是在电脑上）");
  const tool = s.items.find((i): i is ToolItem => i.kind === "tool" && i.id === toolId)!;
  putItem(s, { ...tool, status: outcome === "deny" ? "denied" : status, decidedBy: "user" });
  const then = s.pending.then;
  s.pending = undefined;
  s.running = toolId;
  then(outcome);
}
function sideQuestion(s: Sess, question: string) {
  const answer = `（旁路快问，不进对话）关于「${question}」：这是模拟的回答。`;
  s.aux.side = { id: nid("side"), question, answer: "", state: "answering" };
  pushAux(s);
  let pos = 0;
  const tick = () => {
    pos = Math.min(answer.length, pos + 6);
    s.aux.side = { ...s.aux.side!, answer: answer.slice(0, pos), state: pos < answer.length ? "answering" : "done" };
    pushAux(s);
    if (pos < answer.length) later(s, 60, tick);
  };
  later(s, 400, tick);
}

// ---------------------------------------------------------------- 调用

class CallError extends Error { constructor(readonly error: MobileError) { super(error.message); } }
const err = (code: MobileError["code"], message: string) => new CallError({ code, message });
function live(key: unknown): Sess {
  const s = typeof key === "string" ? find(key) : undefined;
  if (!s) throw err("not_found", "找不到这个会话");
  if (!s.live) throw err("not_live", "这个会话不在线，先继续它");
  return s;
}
const str = (v: unknown, what: string) => { if (typeof v !== "string") throw err("bad_request", `${what}无效`); return v; };
const MODES = ["ask", "acceptEdits", "auto", "plan"];

type Handlers = { [M in keyof MobileMethods]: (p: MobileMethods[M]["params"], c: Client) => MobileMethods[M]["result"] | Promise<MobileMethods[M]["result"]> };
const handlers: Handlers = {
  "sessions.list": () => ({ servers, sessions: summaries() }),
  "session.open": ({ key }, c) => {
    const s = find(str(key, "会话"));
    if (!s) throw err("not_found", "找不到这个会话");
    c.watching = s.key;
    if (!s.live && s.resumable === undefined) later(s, 1000, () => { s.resumable = true; toWatchers(s, { type: "session.snapshot", snapshot: snapshot(s) }); });
    return snapshot(s);
  },
  "session.unwatch": (_p, c) => { c.watching = undefined; },
  "session.resume": async ({ key }, c) => {
    const s = find(str(key, "会话"));
    if (!s) throw err("not_found", "找不到这个会话");
    if (s.live) { c.watching = s.key; return snapshot(s); }
    if (s.resumable === false) throw err("failed", s.notResumableReason ?? "这个会话不能继续");
    await new Promise((r) => setTimeout(r, 800));
    s.live = true; s.status = "ready"; s.key = nid("local"); s.meta.localId = s.key; delete s.resumable;
    c.watching = s.key;
    sessionsChanged();
    return snapshot(s);
  },
  "session.create": ({ serverId, workspace, text, mode, model, effort }, c) => {
    if (!servers.some((x) => x.id === serverId)) throw err("not_found", "找不到这台服务器");
    if (!recent[serverId]?.includes(workspace)) throw err("bad_request", "只能选最近用过的文件夹");
    if (!str(text, "消息").trim()) throw err("bad_request", "第一条消息不能为空");
    if (!MODES.includes(mode)) throw err("forbidden", "手机上不能用这个审批模式");
    const s = makeSession(serverId, text.trim().slice(0, 30), workspace, true, []);
    s.aux.mode = mode; s.aux.model = { ...s.aux.model!, model, effort };
    sessions.push(s);
    putItem(s, { kind: "user", id: nid("u"), text: text.trim(), delivery: "delivered" });
    c.watching = s.key;
    reply(s, text);
    return snapshot(s);
  },
  "workspaces.recent": ({ serverId }) => ({ workspaces: recent[str(serverId, "服务器")] ?? [] }),

  "session.send": ({ key, text, images, nextStepId }) => {
    const s = live(key);
    const body = str(text, "消息").trim();
    if (!body && !images?.length) throw err("bad_request", "消息是空的");
    if (images && (!Array.isArray(images) || images.length > 20)) throw err("bad_request", "图片太多了，一次最多 20 张");
    if (body.startsWith("/btw ") && !images?.length) { sideQuestion(s, body.slice(5).trim()); return; }
    const metas = (images ?? []).map(({ data }) => {
      const head = Buffer.from(str(data, "图片").slice(0, 16), "base64");
      const mimeType = head[0] === 0x89 ? "image/png" : head[0] === 0xff ? "image/jpeg" : head.subarray(0, 4).toString() === "RIFF" ? "image/webp" : head.subarray(0, 3).toString() === "GIF" ? "image/gif" : "";
      if (!mimeType) throw err("bad_request", "只支持 PNG、JPEG、GIF、WebP 图片");
      if (Buffer.byteLength(data, "base64") > 5 * 1024 * 1024) throw err("bad_request", "单张图片不能超过 5 MB");
      return { mimeType };
    });
    const busy = s.status === "busy";
    putItem(s, { kind: "user", id: nid("u"), text: body, ...(metas.length ? { images: metas } : {}), delivery: "delivered", ...(busy ? { appended: true } : {}) });
    if (nextStepId) s.aux.activeNextStep = undefined;
    if (!busy) reply(s, body);
  },
  "session.interrupt": ({ key }) => {
    const s = live(key);
    for (const t of s.timers) clearTimeout(t);
    s.timers.clear();
    const stuck = s.pending?.toolId ?? s.running;
    const tool = s.items.find((i): i is ToolItem => i.kind === "tool" && i.id === stuck);
    if (tool) putItem(s, { ...tool, status: "denied", reason: "已停止" });
    s.pending = undefined; s.running = undefined;
    if (s.status === "busy") endTurn(s, now(), "interrupted");
  },
  "session.continueTurn": ({ key }) => { const s = live(key); putItem(s, { kind: "user", id: nid("u"), text: "继续", continued: true, delivery: "delivered" }); reply(s, "继续"); },
  "session.compact": ({ key }) => {
    const s = live(key);
    const id = nid("compact");
    putItem(s, { kind: "compaction", id, state: "running", trigger: "manual" });
    later(s, 1500, () => { putItem(s, { kind: "compaction", id, state: "done", trigger: "manual", preTokens: 41_000, postTokens: 6_000 }); s.aux.context = { usedTokens: 6_000, maxTokens: 200_000 }; pushAux(s); });
  },
  "session.cancelQueued": () => undefined,
  "session.dismissSide": ({ key }) => { const s = live(key); delete s.aux.side; pushAux(s); },

  "session.decide": ({ key, toolId, decision }) => {
    if (!["allow", "deny", "always"].includes(decision)) throw err("bad_request", "决定无效");
    resolvePending(live(key), str(toolId, "操作"), decision);
  },
  "session.answer": ({ key, toolId, answers }) => {
    if (!Array.isArray(answers)) throw err("bad_request", "回答无效");
    const labels = answers.map((a) => a.other ?? a.selected.join(",")).join("；");
    resolvePending(live(key), str(toolId, "操作"), labels || "（空）");
  },
  "session.skipQuestion": ({ key, toolId }) => resolvePending(live(key), str(toolId, "操作"), "（跳过）"),
  "session.reviewPlan": ({ key, toolId, approved, comment }) => resolvePending(live(key), str(toolId, "操作"), approved ? "allow" : (comment || "没有说明")),

  "session.setMode": ({ key, mode }) => {
    const s = live(key);
    if ((mode as string) === "bypass") throw err("forbidden", "手机上不能切到 bypass 模式");
    if (!MODES.includes(mode)) throw err("bad_request", "审批模式无效");
    s.aux.mode = mode; pushAux(s);
  },
  "session.setModel": ({ key, model, effort }) => {
    const s = live(key);
    s.aux.model = { ...s.aux.model!, ...(model ? { model } : {}), ...(effort !== undefined ? { effort } : {}) };
    pushAux(s);
    putItem(s, { kind: "notice", id: nid("n"), message: `已切换到 ${s.aux.model.model}（${s.aux.model.effort ?? "默认"}）` });
  },

  "session.stopCommand": ({ key, toolId }) => {
    const s = live(key);
    const tool = s.items.find((i): i is ToolItem => i.kind === "tool" && i.id === toolId);
    if (!tool) throw err("not_found", "找不到这个命令");
    putItem(s, { ...tool, status: "done", stoppedByUser: true });
  },
  "session.taskOutput": ({ key }) => { live(key); return { output: "[mock] line 1\n[mock] line 2\n" }; },
  "session.stopTask": ({ key }) => { live(key); },
  "session.wakeNow": ({ key }) => { live(key); },
  "session.cancelWakeup": ({ key }) => { const s = live(key); delete s.aux.wakeup; pushAux(s); },
};

// ---------------------------------------------------------------- HTTP

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json", ".webmanifest": "application/manifest+json" };
const CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'";
const json = (res: http.ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };

async function readBody(req: http.IncomingMessage, limit = 4096): Promise<string> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw new Error("too large"); chunks.push(chunk); }
  return Buffer.concat(chunks).toString("utf8");
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname.startsWith("/debug/")) {
    if (!isLoopback(req) || req.method !== "POST") return json(res, 404, {});
    const what = url.pathname.slice(7);
    if (what === "pair") { newPairCode(); return json(res, 200, { code: pair.code }); }
    if (what === "approve") {
      for (const s of sessions) if (s.pending) { const id = s.pending.toolId; try { resolvePending(s, id, "allow"); } catch { /* ignore */ } }
      return json(res, 200, { ok: true });
    }
    if (what === "revoke") {
      for (const c of authed()) { send(c, { type: "event", event: { type: "revoked" } }); c.ws.close(MOBILE_CLOSE.unauthorized, "revoked"); }
      devices = []; saveDevices(); return json(res, 200, { ok: true });
    }
    if (what === "disable") { for (const c of clients) c.ws.close(MOBILE_CLOSE.disabled, "disabled"); return json(res, 200, { ok: true }); }
    return json(res, 404, {});
  }
  if (!hostOk(req)) { res.writeHead(421); res.end("misdirected"); return; }
  if (url.pathname === "/api/pair") {
    if (req.method !== "POST" || !originOk(req)) return json(res, 403, { error: "forbidden" });
    let body: { code?: unknown; name?: unknown };
    try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: "bad_request" }); }
    if (typeof body.code !== "string" || body.code !== pair.code || Date.now() > pair.expires) return json(res, 403, { error: "配对码无效或已过期，请在电脑上重新显示二维码" });
    const token = random(32);
    const device: Device = { deviceId: random(12), name: String(body.name ?? "手机").slice(0, 40) || "手机", tokenHash: sha256(token), createdAt: now() };
    devices.push(device); saveDevices();
    console.log(`已配对：${device.name}（${device.deviceId}）`);
    newPairCode();
    return json(res, 200, { deviceId: device.deviceId, token, desktop: DESKTOP });
  }
  if (req.method !== "GET") { res.writeHead(405); res.end(); return; }
  if (!STATIC) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": CSP });
    res.end("<!doctype html><meta charset=utf-8><title>heyClaude 模拟网关</title><p>模拟网关在运行。手机页面请用 Vite 开发服务器打开，或用 --static 指定构建目录。</p>");
    return;
  }
  const rel = url.pathname === "/" ? "mobile/index.html" : decodeURIComponent(url.pathname.slice(1));
  const file = path.resolve(STATIC, rel);
  const allowed = [path.join(STATIC, "mobile") + path.sep, path.join(STATIC, "assets") + path.sep];
  if (!allowed.some((dir) => file.startsWith(dir))) { res.writeHead(404); res.end(); return; }
  fs.lstat(file, (e, st) => {
    if (e || !st.isFile()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "content-security-policy": CSP, "x-content-type-options": "nosniff" });
    fs.createReadStream(file).pipe(res);
  });
});

// ---------------------------------------------------------------- WebSocket

const wss = new WebSocketServer({ noServer: true, maxPayload: MOBILE_MAX_FRAME_BYTES });
server.on("upgrade", (req, socket, head) => {
  if (new URL(req.url ?? "/", "http://x").pathname !== "/ws" || !hostOk(req) || !originOk(req)) { socket.write("HTTP/1.1 403 Forbidden\r\n\r\n"); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});
wss.on("connection", (ws: WebSocket) => {
  const c: Client = { ws, lastFrame: now() };
  clients.add(c);
  const authTimer = setTimeout(() => { if (!c.deviceId) ws.close(MOBILE_CLOSE.authTimeout, "auth timeout"); }, 5000);
  ws.on("close", () => { clearTimeout(authTimer); clients.delete(c); });
  ws.on("message", async (raw) => {
    let f: any;
    try { f = JSON.parse(String(raw)); } catch { ws.close(MOBILE_CLOSE.authTimeout, "bad frame"); return; }
    if (!c.deviceId) {
      if (f?.type !== "auth") { ws.close(MOBILE_CLOSE.authTimeout, "auth first"); return; }
      if (f.protocol !== MOBILE_PROTOCOL) { ws.close(MOBILE_CLOSE.protocol, "protocol"); return; }
      const d = devices.find((x) => x.deviceId === f.deviceId && typeof f.token === "string" && x.tokenHash === sha256(f.token));
      if (!d) { ws.close(MOBILE_CLOSE.unauthorized, "unauthorized"); return; }
      clearTimeout(authTimer);
      c.deviceId = d.deviceId; d.lastSeenAt = now(); saveDevices();
      send(c, { type: "ready", desktop: DESKTOP, servers, sessions: summaries() });
      return;
    }
    if (f?.type !== "call" || typeof f.id !== "number" || !(f.method in handlers)) {
      if (typeof f?.id === "number") send(c, { type: "result", id: f.id, ok: false, error: { code: "bad_request", message: "未知的调用" } });
      return;
    }
    try {
      const value = await (handlers as any)[f.method](f.params ?? {}, c);
      send(c, { type: "result", id: f.id, ok: true, ...(value === undefined ? {} : { value }) });
    } catch (e) {
      const error = e instanceof CallError ? e.error : { code: "failed" as const, message: String((e as Error)?.message ?? e) };
      send(c, { type: "result", id: f.id, ok: false, error });
    }
  });
});
setInterval(() => { for (const c of authed()) { send(c, { type: "tick" }); c.ws.ping(); } }, 20_000);

server.listen(PORT, HOST, () => {
  console.log(`heyClaude 手机模拟网关：http://${HOST}:${PORT}（协议 ${MOBILE_PROTOCOL}，已配对 ${devices.length} 台设备，设备文件 ${deviceFile}）`);
  printPair();
});
