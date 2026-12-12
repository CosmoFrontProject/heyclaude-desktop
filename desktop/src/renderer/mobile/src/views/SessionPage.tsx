import { useMemo, useState } from "react";
import { ReviewSession } from "../../../src/InteractionCard";
import { SessionActionsContext } from "../../../src/session-actions";
import { SideQuestionCard } from "../../../src/SideQuestionCard";
import { sessionActions } from "../actions";
import type { Controller } from "../state/controller";
import { pendingInteractions } from "../state/selectors";
import type { View } from "../state/store";
import { Composer } from "./Composer";
import { PendingDock } from "./PendingDock";
import { SavedBar } from "./SavedBar";
import { Transcript } from "./Transcript";
import { SessionControls } from "./SessionControls";
import { TasksSheet } from "./TasksSheet";

export function SessionPage({ view, server, controller, back, onError }: {
  view: View; server?: string; controller: Controller; back(): void; onError(e: unknown): void;
}) {
  const s = view.snapshot, key = s.key;
  const actions = useMemo(() => sessionActions(controller, key), [controller, key]);
  const [sheet, setSheet] = useState<"options" | "tasks">();
  const pending = pendingInteractions(s.items, s.live && !view.stale);
  const status = !s.live ? "已保存" : ({ ready: "已连接", idle: "空闲", closed: "已断开", busy: "工作中", reconnecting: "重连中", connecting: "连接中" })[s.status];
  return <SessionActionsContext.Provider value={actions}><ReviewSession.Provider value={key}>
    <main className="phone-session">
      <header className="session-head"><button onClick={back} aria-label="返回会话列表">‹</button>
        <div><h1>{s.meta.title || "未命名会话"}</h1><small>{server} · {view.stale ? "等待同步" : status}</small></div></header>
      <Transcript view={view} onError={onError}/>
      <div className="phone-bottom"><fieldset disabled={!!view.stale}>
        {!s.live && <SavedBar snapshot={s} resume={() => controller.resume(key)} onError={onError}/>}
        <PendingDock items={pending} onError={onError}/>
        {s.live && s.aux.side && <SideQuestionCard card={s.aux.side} localId={key} onError={onError}/>}
        {s.live && s.aux.wakeup && <div className="wake-bar"><span>{new Date(s.aux.wakeup.at).toLocaleTimeString("zh-CN")} 唤醒 · {s.aux.wakeup.reason}</span>
          <button onClick={() => void controller.call("session.wakeNow", { key }).catch(onError)}>立即唤醒</button>
          <button onClick={() => void controller.call("session.cancelWakeup", { key }).catch(onError)}>取消唤醒</button></div>}
        {(s.live || s.resumable) && <Composer view={view} controller={controller} onError={onError} options={() => setSheet("options")} tasks={() => setSheet("tasks")}/>}
      </fieldset></div>
      {!view.stale && sheet === "options" && <SessionControls s={s} controller={controller} close={() => setSheet(undefined)} onError={onError}/>}
      {!view.stale && sheet === "tasks" && <TasksSheet s={s} controller={controller} close={() => setSheet(undefined)} onError={onError}/>}
    </main></ReviewSession.Provider></SessionActionsContext.Provider>;
}
