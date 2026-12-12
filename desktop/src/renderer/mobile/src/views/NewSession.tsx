import { useState } from "react";
import type { MobileMethods } from "../../../../shared/mobile-protocol";
import type { AppState } from "../state/store";
import type { Controller } from "../state/controller";
import { ModePicker } from "./SessionControls";

export function NewSession({ state, controller, back, onError }: { state: AppState; controller: Controller; back(): void; onError(e: unknown): void }) {
  const [step, setStep] = useState(0), [busy, setBusy] = useState(false);
  const [server, setServer] = useState(state.servers[0]?.id ?? ""), [folders, setFolders] = useState<string[]>([]);
  const [folder, setFolder] = useState(""), [text, setText] = useState("");
  const [mode, setMode] = useState<MobileMethods["session.create"]["params"]["mode"]>("ask"), [model, setModel] = useState("");
  const models = [...new Set(state.sessions.filter(s => s.serverId === server).map(s => s.model).filter(Boolean))];
  async function next() {
    setBusy(true);
    try {
      if (step === 0) {
        const result = await controller.call("workspaces.recent", { serverId: server });
        setFolders(result.workspaces); setFolder(result.workspaces[0] ?? ""); setModel("");
      }
      if (step === 3) await controller.create({ serverId: server, workspace: folder, mode, model, effort: null, text: text.trim() });
      else setStep(step + 1);
    } catch (e) { onError(e); } finally { setBusy(false); }
  }
  return <main className="wizard scroll-page"><header><button onClick={back}>‹ 会话</button><span>{step + 1} / 4</span></header>
    <h1>新建会话</h1><fieldset disabled={busy || state.conn.kind !== "connected"}>
      {step === 0 && <label>服务器<select aria-label="服务器" value={server} onChange={e => setServer(e.target.value)}>
        {state.servers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>}
      {step === 1 && <><label>最近文件夹<select aria-label="最近文件夹" value={folder} onChange={e => setFolder(e.target.value)}>
        {folders.map(f => <option key={f}>{f}</option>)}</select></label>{!folders.length && <p>请先在电脑上使用一个文件夹</p>}</>}
      {step === 2 && <><ModePicker value={mode} choose={setMode}/><label>模型<select aria-label="模型" value={model} onChange={e => setModel(e.target.value)}>
        <option value="">服务器默认</option>{models.map(m => <option key={m}>{m}</option>)}</select></label></>}
      {step === 3 && <label>第一条消息<textarea rows={5} value={text} onChange={e => setText(e.target.value)}/></label>}
      <div className="wizard-actions">{step > 0 && <button onClick={() => setStep(step - 1)}>上一步</button>}
        <button className="primary" disabled={!server || step === 1 && !folder || step === 3 && !text.trim()} onClick={next}>
          {step === 3 ? busy ? "正在创建…" : "发送" : "下一步"}</button></div>
    </fieldset></main>;
}
