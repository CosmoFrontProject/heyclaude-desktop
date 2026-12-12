import type { LiveSession } from "../session";
import { sendSideQuestion } from "../side-question";
import { checkImageCount, userImageFromBytes } from "../../../../src/user-images";
import type { DesktopInfo, MobileMethods, SessionSnapshot } from "../../shared/mobile-protocol";
import { MobileFailure, type Call } from "./calls";

type Session = Pick<LiveSession, "meta" | "awaitingInput" | "items" | "sendUser" | "askSide" | "sideQuestions" | "interrupt" | "continueTurn" |
  "compact" | "cancelQueued" | "dismissSide" | "decide" | "answer" | "skipQuestion" | "reviewPlan" | "setMode" |
  "switchModel" | "stopCommand" | "stopTask" | "wakeNow" | "cancelWakeup" | "bg">;

export interface MobileHost {
  desktop: DesktopInfo;
  list(): MobileMethods["sessions.list"]["result"];
  open(key: string): SessionSnapshot;
  /** 先发出初始快照，再异步检查保存记录。 */
  availability(snapshot: SessionSnapshot, signal: AbortSignal): Promise<SessionSnapshot>;
  resume(key: string, signal: AbortSignal): Promise<SessionSnapshot>;
  create(params: MobileMethods["session.create"]["params"], signal: AbortSignal): Promise<SessionSnapshot>;
  recent(serverId: string): string[];
  live(key: string): Session;
  changed(): void;
}

export type Action = Exclude<Call, { method: "sessions.list" | "workspaces.recent" | "session.open" | "session.unwatch" | "session.resume" | "session.create" }>;
export function act(host: MobileHost, call: Action) {
  const session = host.live(call.params.key);
  function awaiting(toolId: string, kind: "question" | "plan" | "decision") {
    const item = session.items.find(i => i.kind === "tool" && i.id === toolId);
    if (item?.kind !== "tool" || item.status !== "awaiting" || !session.awaitingInput(toolId)) throw new MobileFailure("changed", "这个操作已经处理过了");
    const actual = item.name === "ask_user" ? "question" : item.name === "exit_plan_mode" ? "plan" : "decision";
    if (actual !== kind) throw new MobileFailure("bad_request", "答复与操作类型不符");
  }
  if ((call.method === "session.taskOutput" || call.method === "session.stopTask")
    && !session.bg.list().some(task => task.id === call.params.taskId)) throw new MobileFailure("not_found", "找不到这个后台任务");
  switch (call.method) {
    case "session.send": {
      const { text, images, nextStepId } = call.params;
      let blocks;
      try {
        blocks = (images ?? []).map(({ data }) => {
          const block = userImageFromBytes(Buffer.from(data, "base64"));
          if (block.data !== data) throw new Error("图片编码无效");
          return block;
        });
        checkImageCount(blocks.length, blocks.reduce((sum, b) => sum + Buffer.byteLength(b.data, "base64"), 0));
      } catch (e) { throw new MobileFailure("bad_request", (e as Error).message); }
      if (!nextStepId && sendSideQuestion(session, text, blocks.length)) return;
      return session.sendUser(text.trim(), blocks, nextStepId || undefined);
    }
    case "session.decide":
      awaiting(call.params.toolId, "decision"); session.decide(call.params.toolId, call.params.decision); break;
    case "session.answer":
      awaiting(call.params.toolId, "question");
      try { session.answer(call.params.toolId, call.params.answers); }
      catch { throw new MobileFailure("bad_request", "回答与问题或选项不符"); }
      break;
    case "session.skipQuestion":
      awaiting(call.params.toolId, "question"); session.skipQuestion(call.params.toolId); break;
    case "session.reviewPlan":
      awaiting(call.params.toolId, "plan");
      if (call.params.approved && session.meta.modeChoice?.mode === "plan" && session.meta.modeChoice.afterPlan === "bypass")
        throw new MobileFailure("forbidden", "这个计划批准后会回到 bypass 模式，请在电脑上确认");
      session.reviewPlan(call.params.toolId, call.params.approved, call.params.comment); break;
    case "session.setMode": return session.setMode(call.params.mode);
    case "session.setModel": return session.switchModel(call.params, false);
    case "session.cancelQueued": {
      const result = session.cancelQueued(call.params.ticket);
      return result && { text: result.text };
    }
    case "session.stopCommand":
      if (!session.stopCommand(call.params.toolId)) throw new MobileFailure("not_found", "找不到正在运行的命令");
      return;
    case "session.taskOutput": return session.bg.output(call.params.taskId, 40).then(output => ({ output }));
    case "session.stopTask": return session.stopTask(call.params.taskId);
    case "session.interrupt": return session.interrupt();
    case "session.continueTurn": return session.continueTurn();
    case "session.compact": return session.compact();
    case "session.dismissSide": return session.dismissSide();
    case "session.wakeNow": return session.wakeNow();
    case "session.cancelWakeup": return session.cancelWakeup();
  }
  host.changed();
}
