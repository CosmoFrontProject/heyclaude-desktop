import { WebSocket } from "ws";
import { MOBILE_CLOSE, MOBILE_PROTOCOL, type DesktopFrame, type MobileEvent, type SessionSnapshot } from "../../shared/mobile-protocol";
import { act, type MobileHost } from "./host";
import { MobileFailure, parseCall } from "./calls";
import { Devices } from "./devices";
import { MinuteLimit } from "./pairing";

interface Client {
  ws: WebSocket;
  deviceId?: string;
  watching?: string;
  selection: number;
  alive: boolean;
  lifetime: AbortController;
  probe?: AbortController;
}
type SessionEvent = Exclude<MobileEvent, { type: "sessions" | "revoked" }>;

/**
 * 会话和连接给用户看的提示是中文（“这一轮结束后才能切换”“服务器内存不足…”），电脑窗口也照样显示，原样转给手机。
 * 英文的底层错误（系统调用、库的报错）可能带路径或主机配置，换成通用提示。
 */
export function mobileError(e: unknown): { code: "failed"; message: string } {
  const message = e instanceof Error ? e.message.trim() : "";
  return { code: "failed", message: /^[㐀-鿿「“（]/.test(message) ? message.slice(0, 500) : "操作失败，请在电脑上查看会话或服务器状态" };
}

export class Gateway {
  private clients = new Set<Client>();
  private failures = new MinuteLimit(20);
  private listTimer?: NodeJS.Timeout;
  private heartbeat: NodeJS.Timeout;
  private stopped = false;

  constructor(readonly host: MobileHost, private devices: Devices, private changed: () => void) {
    this.heartbeat = setInterval(() => {
      for (const c of this.clients) {
        if (!c.deviceId || c.ws.readyState !== WebSocket.OPEN) continue;
        if (!c.alive) { c.ws.terminate(); continue; }
        c.alive = false;
        this.send(c, { type: "tick" });
        c.ws.ping();
      }
    }, 20_000);
  }
  private send(c: Client, frame: DesktopFrame) {
    if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(frame));
  }
  get connected() { return [...this.clients].filter(c => c.deviceId && c.ws.readyState === WebSocket.OPEN).length; }
  watching(key: string) { return [...this.clients].some(c => c.watching === key && c.ws.readyState === WebSocket.OPEN); }
  event(key: string, event: SessionEvent) {
    for (const c of this.clients) {
      if (c.watching !== key) continue;
      if (event.type === "session.snapshot") c.watching = event.snapshot.key;
      this.send(c, { type: "event", event });
    }
  }
  private availability(c: Client, snapshot: SessionSnapshot) {
    c.probe?.abort();
    if (snapshot.live || snapshot.resumable !== undefined) return;
    const probe = c.probe = new AbortController();
    void this.host.availability(snapshot, probe.signal).then(updated => {
      if (!probe.signal.aborted && c.watching === snapshot.key)
        this.send(c, { type: "event", event: { type: "session.snapshot", snapshot: updated } });
    }).catch(() => { /* 已离开此会话或记录在检查期间被替换。 */ });
  }
  closed(key: string, snapshot: SessionSnapshot) {
    for (const c of this.clients) if (c.watching === key) {
      c.watching = snapshot.key;
      this.send(c, { type: "event", event: { type: "session.snapshot", snapshot } });
      this.availability(c, snapshot);
    }
  }
  sessionsChanged() {
    if (this.listTimer || !this.connected) return;
    this.listTimer = setTimeout(() => {
      this.listTimer = undefined;
      if (!this.connected) return;
      try {
        const event = { type: "sessions" as const, ...this.host.list() };
        for (const c of this.clients) if (c.deviceId) this.send(c, { type: "event", event });
      } catch {
        for (const c of this.clients) if (c.deviceId) c.ws.close(1011);
      }
    }, 300);
  }
  accept(ws: WebSocket, address: string) {
    ws.on("error", () => ws.terminate());
    if (this.stopped || this.failures.full()) { ws.terminate(); return; }
    const c: Client = { ws, selection: 0, alive: true, lifetime: new AbortController() };
    this.clients.add(c);
    const timer = setTimeout(() => ws.close(MOBILE_CLOSE.authTimeout), 5000);
    ws.on("pong", () => { c.alive = true; });
    ws.on("close", () => {
      clearTimeout(timer);
      c.lifetime.abort(); c.probe?.abort();
      this.clients.delete(c);
      if (c.deviceId && !this.stopped) this.changed();
    });
    ws.on("message", async (raw, binary) => {
      if (this.stopped || ws.readyState !== WebSocket.OPEN) return;
      let frame;
      try { if (binary) throw new Error(); frame = JSON.parse(raw.toString()); }
      catch { ws.close(MOBILE_CLOSE.authTimeout); return; }
      if (!c.deviceId) {
        if (this.failures.full()) { ws.terminate(); return; }
        if (frame?.type !== "auth") { ws.close(MOBILE_CLOSE.authTimeout); return; }
        if (frame.protocol !== MOBILE_PROTOCOL) { ws.close(MOBILE_CLOSE.protocol); return; }
        try {
          if (!this.devices.authenticate(frame.deviceId, frame.token, address)) {
            this.failures.take(); ws.close(MOBILE_CLOSE.unauthorized); return;
          }
          clearTimeout(timer);
          c.deviceId = frame.deviceId;
          this.send(c, { type: "ready", desktop: this.host.desktop, ...this.host.list() });
          this.changed();
        } catch { ws.close(1011); }
        return;
      }
      if (!Number.isSafeInteger(frame?.id)) return;
      try {
        const call = parseCall(frame);
        let value: unknown;
        switch (call.method) {
          case "sessions.list": value = this.host.list(); break;
          case "workspaces.recent": value = { workspaces: this.host.recent(call.params.serverId) }; break;
          case "session.unwatch": c.selection++; c.probe?.abort(); c.watching = undefined; break;
          case "session.open":
          case "session.resume":
          case "session.create": {
            const selection = ++c.selection;
            const snapshot = call.method === "session.open" ? this.host.open(call.params.key)
              : call.method === "session.resume" ? await this.host.resume(call.params.key, c.lifetime.signal) : await this.host.create(call.params, c.lifetime.signal);
            if (selection === c.selection && ws.readyState === WebSocket.OPEN) c.watching = snapshot.key;
            this.send(c, { type: "result", id: call.id, ok: true, value: snapshot });
            if (selection === c.selection && !c.lifetime.signal.aborted) this.availability(c, snapshot);
            return;
          }
          default: value = await act(this.host, call);
        }
        this.send(c, { type: "result", id: call.id, ok: true, value });
      } catch (e) {
        const error = e instanceof MobileFailure ? { code: e.code, message: e.message } : mobileError(e);
        this.send(c, { type: "result", id: frame.id, ok: false, error });
      }
    });
  }
  revoke(id: string) {
    this.devices.revoke(id);
    for (const c of this.clients) if (c.deviceId === id) {
      this.send(c, { type: "event", event: { type: "revoked" } });
      c.lifetime.abort(); c.probe?.abort();
      c.ws.close(MOBILE_CLOSE.unauthorized);
    }
    this.changed();
  }
  stop() {
    this.stopped = true;
    clearInterval(this.heartbeat);
    clearTimeout(this.listTimer);
    for (const c of this.clients) {
      c.lifetime.abort(); c.probe?.abort(); c.ws.close(MOBILE_CLOSE.disabled);
    }
  }
}
