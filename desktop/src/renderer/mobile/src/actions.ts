import type { SessionActions } from "../../src/session-actions";
import type { Controller } from "./state/controller";
import { MobileCallError } from "./net/errors";

export function sessionActions(controller: Controller, sessionKey: string): SessionActions {
  function key(localId = sessionKey) {
    const view = controller.store.getState().view;
    if (localId !== sessionKey || view?.key !== localId || view.stale)
      throw new MobileCallError("disconnected", "会话已断开");
    return localId;
  }
  return {
    decide: async (toolId, decision, id) => controller.call("session.decide", { key: key(id), toolId, decision }),
    answer: async (toolId, answers, id) => controller.call("session.answer", { key: key(id), toolId, answers }),
    skipQuestion: async (toolId, id) => controller.call("session.skipQuestion", { key: key(id), toolId }),
    reviewPlan: async (toolId, approved, comment, id) => controller.call("session.reviewPlan", { key: key(id), toolId, approved, comment }),
    stopCommand: async toolId => controller.call("session.stopCommand", { key: key(), toolId }),
    sendNextStep: async (text, _images, id, nextStepId) => controller.send({ key: key(id), text, nextStepId }),
    dismissSide: async id => controller.call("session.dismissSide", { key: key(id) }),
  };
}
