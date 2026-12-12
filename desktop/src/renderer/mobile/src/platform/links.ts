import { isClaudeUrl } from "../../../../../../src/client/claude-network";
import { copyText } from "./clipboard";

function address(raw: string) {
  try { const url = new URL(raw); if (["http:", "https:"].includes(url.protocol)) return url; } catch { /* 无效地址 */ }
}
export function mobileLinks(notice: (s: string) => void, copy = copyText,
  open = (url: string) => window.open(url, "_blank", "noopener,noreferrer")) {
  return {
    href(raw: string) { const url = address(raw); return url && !isClaudeUrl(url) ? url.href : undefined; },
    async activate(raw: string) {
      const url = address(raw);
      if (!url) return;
      if (!isClaudeUrl(url)) { open(url.href); return; }
      try { await copy(raw); notice("已复制链接；Claude 相关页面不在手机上打开"); }
      catch { notice("复制失败，请长按链接文字复制"); }
    },
  };
}
