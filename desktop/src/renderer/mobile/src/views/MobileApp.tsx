import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { LinkPolicy } from "../../../src/Message";
import { MobileClient } from "../net/client";
import { errorText } from "../net/errors";
import { defaultDeviceName, pair } from "../net/pairing";
import { writeDevice } from "../net/device";
import { mobileLinks } from "../platform/links";
import { trackViewport } from "../platform/viewport";
import { Controller } from "../state/controller";
import type { Route } from "../state/store";
import { ConnectionBar } from "./ConnectionBar";
import { SessionPage } from "./SessionPage";
import { SessionList } from "./SessionList";
import { PairScreen } from "./PairScreen";
import { NewSession } from "./NewSession";
import { Toast } from "./Toast";

function historyRoute(): Route {
  const r = history.state?.mobileRoute;
  if (r?.page === "new" || (r?.page === "session" && typeof r.key === "string")) return r;
  return { page: "list" };
}
export function MobileApp({ pairCode }: { pairCode?: string }) {
  const [toast, setToast] = useState<{ text: string }>();
  const notice = useCallback((text: string) => setToast({ text }), []);
  const onError = useCallback((e: unknown) => notice(errorText(e)), [notice]);
  const [controller] = useState(() => new Controller(new MobileClient(), onError));
  const state = useSyncExternalStore(controller.store.subscribe, controller.store.getState);
  const links = useMemo(() => mobileLinks(notice), [notice]);
  const [pairError, setPairError] = useState<string>();
  const [pairing, setPairing] = useState(pairCode !== undefined);
  const [name, setName] = useState(() => localStorage.getItem("heyclaude.deviceName") || defaultDeviceName(navigator.userAgent));
  const navigate = useCallback((route: Route) => {
    if (route.page !== "session") controller.leaveSession(route);
    else void controller.openSession(route.key).catch(e => {
      const current = controller.store.getState().route;
      if (current.page !== "session" || current.key !== route.key) return;
      onError(e);
      if (!controller.store.getState().view) controller.leaveSession();
    });
  }, [controller, onError]);
  useEffect(() => {
    let active = true;
    const original = historyRoute();
    const pop = () => navigate(historyRoute());
    window.addEventListener("popstate", pop);
    const viewportOff = trackViewport();
    let off: (() => void) | undefined;
    async function start() {
      if (pairCode !== undefined) {
        try { const device = await pair(pairCode, name || defaultDeviceName(navigator.userAgent)); if (!active) return; writeDevice(localStorage, device); }
        catch (e) { if (active) setPairError(errorText(e)); return; }
        finally { if (active) setPairing(false); }
      }
      if (!active) return;
      let restored = false;
      off = controller.store.subscribe(() => {
        const s = controller.store.getState();
        if (s.conn.kind === "connected" && s.desktop && !restored) {
          restored = true; off?.(); if (original.page !== "list") navigate(original);
        }
      });
      controller.start();
    }
    void start();
    return () => { active = false; off?.(); window.removeEventListener("popstate", pop); viewportOff(); controller.stop(); };
  }, [controller, navigate, pairCode]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(undefined), 3600);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    if (state.conn.kind === "unauthorized" || state.desktop)
      history.replaceState({ ...history.state, mobileRoute: state.route }, "");
  }, [state.route, state.desktop, state.conn.kind]);
  function push(route: Route) {
    history.pushState({ ...history.state, mobileRoute: route, phoneChild: true }, "");
    navigate(route);
  }
  function back() { if (history.state?.phoneChild) history.back(); else navigate({ page: "list" }); }
  const pairScreen = pairing || pairError || state.conn.kind === "unpaired" || state.conn.kind === "unauthorized";
  return <LinkPolicy.Provider value={links}><div className="phone-app">
    <ConnectionBar conn={state.conn} retry={controller.retry}/>
    {pairScreen ? <PairScreen revoked={state.conn.kind === "unauthorized"} error={pairError} pairing={pairing} name={name} rename={s => {
      setName(s); localStorage.setItem("heyclaude.deviceName", s);
    }}/> : state.route.page === "new" ? <NewSession state={state} controller={controller} back={back} onError={onError}/>
      : state.route.page === "session" ? state.view ? <SessionPage key={state.view.retiredKeys?.[0] ?? state.view.key} view={state.view}
        server={state.servers.find(s => s.id === state.view!.snapshot.serverId)?.name} controller={controller} back={back} onError={onError}/>
        : <main className="scroll-page"><button onClick={back}>‹ 会话</button><p>正在打开会话…</p></main>
      : <SessionList state={state} open={key => push({ page: "session", key })} create={() => push({ page: "new" })} refresh={() => controller.refresh()} onError={onError}/>}
    <Toast text={toast?.text}/></div></LinkPolicy.Provider>;
}
