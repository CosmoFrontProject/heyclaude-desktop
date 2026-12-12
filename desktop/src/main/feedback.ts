import type { Connection, FeedbackDraft } from "../shared/types";
import { RESULT_CODES, VERSION_RE, type ResultCode } from "./update/manifest";

interface DiagnosticSource {
  version: string; release: number; packaged: boolean;
  macOS?: string; arch: string; electron: string; protocol: number;
  connection?: Connection; serverVersion?: string; updateResult?: ResultCode;
}

const systemVersion = /^\d{1,4}(?:\.\d{1,4}){1,2}$/;
// scripts/build-server.mjs emits a package version, a 12-digit hex digest and an optional release prefix.
const managedVersion = /^(?:r[1-9]\d{0,9}-)?\d{1,6}\.\d{1,6}\.\d{1,6}-[a-f0-9]{12}$/;
const numberOrUnknown = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : "未知";

/** Construct public text field by field. No free-form value from a profile, log or remote message is copied. */
export function sanitizeDiagnostics(source: DiagnosticSource): string {
  const c = source.connection;
  const ssh = c?.kind === "ssh" ? c : undefined;
  const lines = [
    `应用版本：${VERSION_RE.test(source.version) ? source.version : "未知"}（发布序号 ${numberOrUnknown(source.release)}）`,
    `构建：${source.packaged ? "打包版" : "开发版"}`,
    `macOS：${source.macOS && systemVersion.test(source.macOS) ? source.macOS : "不适用或未知"}`,
    `CPU 架构：${["arm64", "x64", "ia32", "arm"].includes(source.arch) ? source.arch : "未知"}`,
    `Electron：${systemVersion.test(source.electron) ? source.electron : "未知"}`,
    `协议版本：${numberOrUnknown(source.protocol)}`,
  ];
  if (ssh) {
    lines.push(`运行方式：${ssh.isolation === "container" || ssh.isolation === "none" || ssh.isolation === "preinstalled" ? ssh.isolation : "未知"}`,
      `出口：${ssh.egress === "relay" ? "relay" : ssh.egress === undefined || ssh.egress === "direct" ? "direct" : "未知"}`,
      `网关兼容：${ssh.stripBetas === true ? "是" : "否"}`);
  }
  if (c) lines.push(`认证：${c.authMode === "api-key" || c.authMode === "claude-login" ? c.authMode : "未知"}`);
  if (ssh && source.serverVersion && managedVersion.test(source.serverVersion)) lines.push(`托管服务器版本：${source.serverVersion}`);
  lines.push(`最近更新结果码：${source.updateResult && RESULT_CODES.includes(source.updateResult) ? source.updateResult : "none"}`);
  return lines.join("\n");
}

const fields = ["type", "title", "description", "includeDiagnostics"];
export function parseFeedback(input: unknown): FeedbackDraft {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).length !== fields.length || !fields.every(key => Object.hasOwn(input, key))) throw new Error("反馈字段无效");
  const { type, title, description, includeDiagnostics } = input as Record<string, unknown>;
  if (type !== "bug" && type !== "suggestion") throw new Error("反馈类型无效");
  if (typeof title !== "string" || !title.trim() || title.length > 240 || Array.from(title).length > 120 || /[\r\n]/.test(title))
    throw new Error("请填写 120 字以内的单行标题");
  if (typeof description !== "string" || typeof includeDiagnostics !== "boolean") throw new Error("反馈字段无效");
  return { type, title: title.trim(), description, includeDiagnostics };
}

export function feedbackBody(draft: FeedbackDraft, preview?: string): string {
  const parts = [`类型：${draft.type === "bug" ? "Bug" : "建议"}`, "## 描述", draft.description];
  if (draft.includeDiagnostics) {
    if (!preview) throw new Error("请重新打开反馈以预览诊断信息");
    parts.push(`<details>\n<summary>诊断信息</summary>\n\n\`\`\`text\n${preview}\n\`\`\`\n\n</details>`);
  }
  return parts.join("\n\n");
}

const issuePage = "https://github.com/CosmoFrontProject/heyclaude-releases/issues/new?";
const maxUrl = 7500;
const truncated = "（内容过长已截断，请在页面上补充）";

export function feedbackUrl(draft: FeedbackDraft, preview?: string): string {
  const url = (description: string) => issuePage + new URLSearchParams({
    title: draft.title, body: feedbackBody({ ...draft, description }, preview), labels: draft.type === "bug" ? "bug" : "建议",
  }).toString();
  if (draft.description.length <= maxUrl) {
    const full = url(draft.description);
    if (full.length <= maxUrl) return full;
  }
  // Count the encoded URL, but cut only between Unicode code points. Even ASCII cannot fit beyond this prefix.
  const chars = Array.from(draft.description.slice(0, maxUrl));
  let low = 0, high = chars.length;
  const prefix = (n: number) => url(chars.slice(0, n).join("") + "\n" + truncated);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (prefix(mid).length <= maxUrl) low = mid;
    else high = mid - 1;
  }
  return prefix(low);
}
