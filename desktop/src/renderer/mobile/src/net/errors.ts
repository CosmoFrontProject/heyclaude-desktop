import type { MobileErrorCode } from "../../../../shared/mobile-protocol";

export class MobileCallError extends Error {
  constructor(readonly code: MobileErrorCode | "disconnected", message: string) { super(message); }
}
export function errorText(error: unknown) {
  if (error instanceof MobileCallError) {
    if (error.code === "changed") return "已在电脑上处理";
    if (error.code === "not_live") return "会话已断开，先点继续";
    if (error.code === "disconnected") return "连接断开了，重连后再试";
  }
  return error instanceof Error ? error.message : "操作失败，请重试";
}
