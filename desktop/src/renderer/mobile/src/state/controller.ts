import type { MobileMethod, MobileMethods, SessionSnapshot } from "../../../../shared/mobile-protocol";
import { MobileClient } from "../net/client";
import { MobileCallError } from "../net/errors";
import { createStore, type Route } from "./store";

export class Controller {
  readonly store = createStore();
  private revision = 0;
  private watching: Promise<unknown> = Promise.resolve();
  private cleanup: (() => void)[] = [];
  constructor(private client: MobileClient, private notify: (e: unknown) => void) {}
  start() {
    const { dispatch } = this.store;
    this.cleanup = [
      this.client.states.subscribe(conn => {
        if (conn.kind === "unauthorized") { this.revision++; dispatch({ type: "unauthorized" }); }
        else dispatch({ type: conn.kind === "connected" ? "conn" : "disconnected", conn });
      }),
      this.client.ready.subscribe(dispatch),
      this.client.events.subscribe(dispatch),
      this.client.resumed.subscribe(() => { void this.restore(); }),
    ];
    this.client.start();
  }
  stop() { this.revision++; this.client.stop(); this.cleanup.splice(0).forEach(off => off()); }
  retry = () => this.client.retry();
  call = <M extends MobileMethod>(method: M, params: MobileMethods[M]["params"]) => this.client.call(method, params);
  async refresh() { this.store.dispatch({ type: "sessions", ...await this.call("sessions.list", {}) }); }
  // 网关每条连接只关注一个会话。按导航顺序发请求，异步的继续操作不能抢回已离开的会话。
  private watch<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.watching.then(fn);
    this.watching = result.catch(() => {});
    return result;
  }
  private apply(snapshot: SessionSnapshot, revision: number, type: "opened" | "resumed") {
    if (this.revision !== revision) throw new Error("页面已切换");
    this.store.dispatch({ type, snapshot });
    return snapshot;
  }
  private restore() {
    const revision = this.revision;
    return this.watch(async () => {
      // 前台探活可能刚好遇到继续或新建。等该操作落定，再读取它返回的新键。
      const { route } = this.store.getState();
      if (route.page !== "session" || revision !== this.revision) return;
      try {
        const snapshot = await this.call("session.open", { key: route.key });
        if (revision === this.revision) this.apply(snapshot, revision, "opened");
      } catch (e) {
        if (revision !== this.revision) return;
        if (e instanceof MobileCallError && e.code === "not_found") {
          this.leaveSession();
          this.notify(new Error("原会话已不存在，请重新选择会话"));
        } else this.notify(e);
      }
    });
  }
  openSession(key: string) {
    const revision = ++this.revision;
    this.store.dispatch({ type: "route", route: { page: "session", key } });
    return this.watch(async () => this.apply(await this.call("session.open", { key }), revision, "opened"));
  }
  leaveSession(route: Route = { page: "list" }) {
    // 新建中的调用也会让网关开始关注，离开向导时把 unwatch 排在它之后。
    const mayWatch = this.store.getState().route.page !== "list";
    this.revision++;
    this.store.dispatch({ type: "route", route });
    if (mayWatch && this.client.state.kind === "connected") void this.watch(() => this.call("session.unwatch", {})).catch(this.notify);
  }
  resume(key: string) {
    const revision = this.revision;
    return this.watch(async () => {
      const view = this.store.getState().view;
      if (revision !== this.revision || view?.key !== key) throw new Error("会话已切换");
      if (view.snapshot.live) return view.snapshot;
      return this.apply(await this.call("session.resume", { key }), revision, "resumed");
    });
  }
  async send(params: MobileMethods["session.send"]["params"]) {
    const view = this.store.getState().view;
    if (!view || view.key !== params.key || view.stale) throw new MobileCallError("disconnected", "请重新连接");
    const key = view.snapshot.live ? params.key : (await this.resume(params.key)).key;
    await this.call("session.send", { ...params, key });
  }
  create(params: MobileMethods["session.create"]["params"]) {
    const revision = ++this.revision;
    return this.watch(async () => this.apply(await this.call("session.create", params), revision, "opened"));
  }
}
