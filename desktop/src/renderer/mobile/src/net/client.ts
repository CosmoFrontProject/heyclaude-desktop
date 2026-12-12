import { MOBILE_CLOSE, MOBILE_MAX_FRAME_BYTES, MOBILE_PROTOCOL, type DesktopFrame, type MobileEvent,
  type MobileMethods, type MobileMethod, type PhoneFrame } from "../../../../shared/mobile-protocol";
import { clearDevice, readDevice, type DeviceStorage } from "./device";
import { Backoff } from "./backoff";
import { MobileCallError } from "./errors";

export type Connection = { kind: "unpaired" | "unauthorized" | "connecting" | "connected" }
  | { kind: "disabled" | "reconnecting"; inMs: number };
export type Ready = Extract<DesktopFrame, { type: "ready" }>;
interface Environment {
  socket: (url: string) => WebSocket;
  location: Pick<Location, "host" | "protocol">;
  reload: () => void;
  accepted?: () => void;
  storage: DeviceStorage;
  doc: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  online: EventTarget;
  later: (fn: () => void, ms: number) => number;
  cancel: (id: number) => void;
  backoff: Backoff;
}
function browser(): Environment {
  return { socket: url => new WebSocket(url), location, storage: localStorage, doc: document, online: window,
    later: window.setTimeout.bind(window), cancel: window.clearTimeout.bind(window), backoff: new Backoff(),
    accepted: () => {
      if (history.state?.protocolReload) {
        const { protocolReload: _retry, ...page } = history.state;
        history.replaceState(page, "");
      }
    },
    reload: () => {
      if (history.state?.protocolReload) return;
      history.replaceState({ ...history.state, protocolReload: true }, "");
      location.reload();
    } };
}
class Signal<T> {
  private listeners = new Set<(value: T) => void>();
  subscribe = (fn: (value: T) => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  emit(value: T) { for (const fn of this.listeners) fn(value); }
}
const disconnected = () => new MobileCallError("disconnected", "连接断开了，重连后再试");

export class MobileClient {
  readonly states = new Signal<Connection>();
  readonly ready = new Signal<Ready>();
  readonly events = new Signal<MobileEvent>();
  readonly resumed = new Signal<void>();
  state: Connection = { kind: "unpaired" };
  private socket?: WebSocket;
  private retryTimer?: number;
  private idleTimer?: number;
  private running = false;
  private seenReady = false;
  private reloaded = false;
  private seq = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (e: Error) => void }>();
  constructor(private env: Environment = browser()) {}
  start() {
    if (this.running) return;
    this.running = true;
    this.env.doc.addEventListener("visibilitychange", this.visible);
    this.env.online.addEventListener("online", this.retry);
    this.retry();
  }
  stop() {
    this.running = false;
    this.env.doc.removeEventListener("visibilitychange", this.visible);
    this.env.online.removeEventListener("online", this.retry);
    this.release();
  }
  private visible = () => {
    if (this.env.doc.visibilityState !== "visible") return;
    if (this.state.kind !== "connected") { this.retry(); return; }
    const socket = this.socket;
    void this.call("sessions.list", {}).then(list => {
      if (this.socket !== socket) return;
      this.events.emit({ type: "sessions", ...list });
      this.resumed.emit();
    }).catch(() => { /* 断开时由连接状态机统一恢复。 */ });
  };
  private set(state: Connection) { this.state = state; this.states.emit(state); }
  private release() {
    if (this.retryTimer !== undefined) this.env.cancel(this.retryTimer);
    if (this.idleTimer !== undefined) this.env.cancel(this.idleTimer);
    this.retryTimer = this.idleTimer = undefined;
    const ws = this.socket;
    this.socket = undefined;
    if (ws) ws.close();
    for (const p of this.pending.values()) p.reject(disconnected());
    this.pending.clear();
  }
  private closed(code: number) {
    this.release();
    if (!this.running) return;
    if (code === MOBILE_CLOSE.unauthorized) {
      this.stop();
      clearDevice(this.env.storage);
      this.set({ kind: "unauthorized" });
      return;
    }
    const inMs = this.env.backoff.next();
    this.set({ kind: code === MOBILE_CLOSE.disabled ? "disabled" : "reconnecting", inMs });
    if (code === MOBILE_CLOSE.protocol && !this.reloaded) { this.reloaded = true; this.env.reload(); }
    this.retryTimer = this.env.later(this.retry, inMs);
  }
  retry = () => {
    if (!this.running || this.state.kind === "connected" && this.socket) return;
    this.release();
    const device = readDevice(this.env.storage);
    if (!device) { this.set({ kind: "unpaired" }); return; }
    this.set({ kind: "connecting" });
    const { protocol, host } = this.env.location;
    let ws: WebSocket;
    try { ws = this.env.socket((protocol === "https:" ? "wss://" : "ws://") + host + "/ws"); }
    catch { this.closed(0); return; }
    this.socket = ws;
    const arm = () => {
      if (this.idleTimer !== undefined) this.env.cancel(this.idleTimer);
      this.idleTimer = this.env.later(() => { if (ws === this.socket) this.closed(0); }, 45000);
    };
    arm();
    ws.onopen = () => {
      if (ws === this.socket) ws.send(JSON.stringify({ type: "auth", ...device, protocol: MOBILE_PROTOCOL } satisfies PhoneFrame));
    };
    ws.onclose = e => { if (ws === this.socket) this.closed(e.code); };
    ws.onmessage = e => {
      if (ws !== this.socket) return;
      arm();
      let frame: DesktopFrame;
      try { frame = JSON.parse(e.data); } catch { this.closed(0); return; }
      switch (frame.type) {
        case "ready":
          this.env.backoff.reset();
          this.env.accepted?.();
          this.set({ kind: "connected" });
          this.ready.emit(frame);
          if (this.seenReady) this.resumed.emit();
          this.seenReady = true;
          break;
        case "event":
          if (frame.event.type === "revoked") this.closed(MOBILE_CLOSE.unauthorized);
          this.events.emit(frame.event);
          break;
        case "result": {
          const p = this.pending.get(frame.id);
          this.pending.delete(frame.id);
          if (frame.ok) p?.resolve(frame.value);
          else p?.reject(new MobileCallError(frame.error.code, frame.error.message));
        }
      }
    };
  };
  async call<M extends MobileMethod>(method: M, params: MobileMethods[M]["params"]): Promise<MobileMethods[M]["result"]> {
    const ws = this.socket;
    if (!ws || this.state.kind !== "connected" || ws.readyState !== 1) throw disconnected();
    const id = ++this.seq;
    const payload = JSON.stringify({ type: "call", method, params, id });
    if (new Blob([payload]).size > MOBILE_MAX_FRAME_BYTES) throw new MobileCallError("bad_request", "消息太大，请减少图片或文字后再发");
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: value => resolve(value as MobileMethods[M]["result"]), reject });
      try { ws.send(payload); } catch { this.closed(0); }
    });
  }
}
