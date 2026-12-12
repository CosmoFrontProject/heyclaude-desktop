import type { MobileMethods, SessionSnapshot } from "../../../../shared/mobile-protocol";
import { contextMeter, effortName } from "../../../src/presentation";
import type { Controller } from "../state/controller";
import { Sheet } from "./Sheet";

type Mode = MobileMethods["session.setMode"]["params"]["mode"];
const modes: Record<Mode, string> = { ask: "每次询问", acceptEdits: "自动编辑", auto: "Auto", plan: "计划" };
export function ModePicker({ value, choose, scheduled, nativeAuto }: {
  value?: string; choose(m: Mode): void; scheduled?: boolean; nativeAuto?: boolean;
}) {
  return <label>审批模式{value === "bypass" && <small>当前为 Bypass</small>}
    <select aria-label="审批模式" value={value === "bypass" ? "" : value ?? "ask"} onChange={e => choose(e.target.value as Mode)}>
      {value === "bypass" && <option value="" disabled>选择审批模式</option>}
      {(Object.keys(modes) as Mode[]).map(m => <option key={m} value={m} disabled={scheduled && m === "plan"}>
        {m === "auto" && nativeAuto !== undefined ? "Auto · " + (nativeAuto ? "原生" : "本机规则") : modes[m]}</option>)}
    </select></label>;
}
export function SessionControls({ s, controller, close, onError }: {
  s: SessionSnapshot; controller: Controller; close(): void; onError(e: unknown): void;
}) {
  const { aux, key } = s, model = aux.model;
  const ready = s.status === "ready" && aux.queueAhead === undefined;
  const switchable = ready && !!model?.canSwitch;
  const current = model?.models?.find(m => m.id === model.model || m.resolved === model.model);
  const meter = aux.context && contextMeter(aux.context);
  return <Sheet title="会话选项" close={close}>
    <ModePicker value={aux.mode} scheduled={!!s.meta.taskId} nativeAuto={aux.nativeAuto}
      choose={mode => void controller.call("session.setMode", { key, mode }).catch(onError)}/>
    <label>模型<select disabled={!switchable} value={current?.id ?? model?.model ?? s.meta.model}
      onChange={e => void controller.call("session.setModel", { key, model: e.target.value }).catch(onError)}>
      {!current && <option value={model?.model ?? s.meta.model}>{model?.model || s.meta.model || "服务器默认"}</option>}
      {model?.models?.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
    <label>推理强度<select disabled={!switchable} value={model?.effort ?? ""} onChange={e => {
      const effort = (e.target.value || null) as NonNullable<typeof model>["effort"];
      void controller.call("session.setModel", { key, effort }).catch(onError);
    }}><option value="">默认</option>{(current?.efforts ?? ["low", "medium", "high", "xhigh", "max"] as const).map(v =>
      <option key={v} value={v}>{effortName(v)}</option>)}</select></label>
    {!switchable && <p>{!ready ? "这一轮结束后才能切换模型" : "此服务器不支持切换模型"}</p>}
    {meter && <div className={'phone-meter ' + meter.level}><p>{meter.title}</p><progress max={100} value={meter.percent}/></div>}
    {aux.canCompact && <><p>压缩会把之前的对话总结成摘要，腾出空间。</p><button className="secondary" disabled={!ready} onClick={() => {
      close(); void controller.call("session.compact", { key }).catch(onError);
    }}>立即压缩</button></>}
  </Sheet>;
}
