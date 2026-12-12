// Issue #21: what a fork does not carry over, said the same way in the confirmation popover and in the fork's first row.
import type { ForkKind } from "./types";

export const FORK_LIMITS = [
  "电脑上的文件不会跟着回退，之后的改动都还在。",
  "新会话没有原会话的撤销快照、后台任务和工作树状态。",
  "两个会话的恢复凭据各自独立，继续或删除一个不影响另一个。",
];

/** The row that opens a fork: where it came from, and what it does not carry over. */
export function forkNotice(sourceTitle: string, kind: ForkKind): string {
  const where = kind === "edit" ? `从「${sourceTitle}」里你的一条消息之前分叉，原消息已放回输入框。` : `从「${sourceTitle}」分叉。`;
  return `${where}以上是原会话的内容，Claude 记得它们。${FORK_LIMITS.join("")}`;
}
