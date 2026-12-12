import type { DesktopInfo, MobileEvent, MobileServer, SessionSnapshot, SessionSummary } from "../../../../shared/mobile-protocol";
import type { Connection, Ready } from "../net/client";

export interface View { key: string; snapshot: SessionSnapshot; stale?: boolean; retiredKeys?: string[]; suggestion?: string; notice?: string }
export type Route = { page: "list" | "new" } | { page: "session"; key: string };
export interface AppState { conn: Connection; desktop?: DesktopInfo; servers: MobileServer[]; sessions: SessionSummary[]; view?: View; route: Route }
export const initial: AppState = { conn: { kind: "unpaired" }, servers: [], sessions: [], route: { page: "list" } };
export type Action = Ready | MobileEvent | { type: "conn"; conn: Connection } | { type: "disconnected"; conn: Connection }
  | { type: "unauthorized" } | { type: "opened" | "resumed"; snapshot: SessionSnapshot } | { type: "route"; route: Route };

export function reduce(state: AppState, a: Action): AppState {
  const view = state.view;
  switch (a.type) {
    case "ready": return { ...state, desktop: a.desktop, servers: a.servers, sessions: a.sessions };
    case "sessions": return { ...state, servers: a.servers, sessions: a.sessions };
    case "route": return { ...state, route: a.route, view: a.route.page === "session" && a.route.key === view?.key ? view : undefined };
    case "conn": return { ...state, conn: a.conn };
    case "disconnected": return { ...state, conn: a.conn, view: view && { ...view, stale: true } };
    case "unauthorized": case "revoked": return { ...initial, conn: { kind: "unauthorized" } };
    case "session.snapshot": {
      if (!view || a.snapshot.serverId !== view.snapshot.serverId) return state;
      const { id, localId } = a.snapshot.meta;
      if (view.retiredKeys?.includes(a.snapshot.key)) return state;
      if (a.snapshot.key !== view.key && !(localId && localId === view.snapshot.meta.localId) && id !== view.snapshot.meta.id) return state;
    }
    // 整张快照同时更新路由键，旧订阅的增量会被下面的键检查丢弃。
    case "resumed": case "opened": {
      const key = a.snapshot.key;
      const retiredKeys = view && view.key !== key ? [...(view.retiredKeys ?? []), view.key] : view?.retiredKeys;
      return { ...state, view: { key, snapshot: a.snapshot, retiredKeys }, route: { page: "session", key } };
    }
  }
  if (!view || view.key !== a.key) return state;
  const snapshot = view.snapshot;
  switch (a.type) {
    case "session.prompt_suggestion": return { ...state, view: { ...view, suggestion: a.text } };
    case "session.item": {
      const items = snapshot.items.slice();
      const i = items.findIndex(it => it.id === a.item.id);
      if (i < 0) items.push(a.item); else items[i] = a.item;
      return { ...state, view: { ...view, snapshot: { ...snapshot, items }, suggestion: a.item.kind === "user" ? undefined : view.suggestion } };
    }
    case "session.status": return { ...state, view: { ...view, snapshot: { ...snapshot, status: a.status, meta: a.meta, live: a.live } } };
    case "session.aux": return { ...state, view: { ...view, snapshot: { ...snapshot, aux: a.aux } } };
  }
}
export function createStore(reducer = reduce) {
  let state = initial;
  const subscribers = new Set<() => void>();
  return {
    getState: () => state,
    subscribe: (fn: () => void) => { subscribers.add(fn); return () => { subscribers.delete(fn); }; },
    dispatch: (a: Action) => {
      const next = reducer(state, a);
      if (next !== state) { state = next; for (const fn of subscribers) fn(); }
    },
  };
}
