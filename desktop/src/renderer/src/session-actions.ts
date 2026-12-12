import { createContext } from "react";
import { undoChange } from "./undo";

type Desktop = Window["heyclaude"];
export interface SessionActions extends Pick<Desktop, "decide" | "answer" | "skipQuestion" | "reviewPlan" | "stopCommand"> {
  sendNextStep: Desktop["send"];
  dismissSide: Desktop["dismissSideQuestion"];
  undo?: typeof undoChange;
  /** Local UI: the picture of a screenshot call (desktop only; the phone shows the text line). */
  toolImage?: Desktop["toolImage"];
}

// 延迟读取桥接对象，手机浏览器可以加载同一组卡片。
const desktopActions: SessionActions = {
  decide: (...args) => window.heyclaude.decide(...args),
  answer: (...args) => window.heyclaude.answer(...args),
  skipQuestion: (...args) => window.heyclaude.skipQuestion(...args),
  reviewPlan: (...args) => window.heyclaude.reviewPlan(...args),
  stopCommand: (...args) => window.heyclaude.stopCommand(...args),
  sendNextStep: (...args) => window.heyclaude.send(...args),
  dismissSide: (...args) => window.heyclaude.dismissSideQuestion(...args),
  undo: undoChange,
  toolImage: (...args) => window.heyclaude.toolImage(...args),
};
export const SessionActionsContext = createContext(desktopActions);
