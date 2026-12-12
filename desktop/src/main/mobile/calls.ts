import { EFFORT_LEVELS, MODEL_ID } from "../../../../src/protocol";
import { MAX_IMAGE_BYTES, MAX_USER_IMAGES } from "../../../../src/limits";
import type { MobileErrorCode, MobileMethod, PhoneFrame } from "../../shared/mobile-protocol";

export class MobileFailure extends Error {
  constructor(readonly code: MobileErrorCode, message: string) { super(message); }
}
export type Call = Extract<PhoneFrame, { type: "call" }>;
type Rule = (value: unknown) => boolean;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.length <= 100_000;
const id: Rule = v => typeof v === "string" && v.length > 0 && v.length <= 512;
const model: Rule = v => typeof v === "string" && MODEL_ID.test(v);
const effort: Rule = v => v === null || EFFORT_LEVELS.some(e => e === v);
const mode: Rule = v => ["ask", "auto", "acceptEdits", "plan"].some(m => m === v);
const optional = (rule: Rule): Rule => v => v === undefined || rule(v);
const key = { key: id };
const tool = { ...key, toolId: id };
const task = { ...key, taskId: id };

function fields(value: unknown, rules: Record<string, Rule>) {
  return record(value) && Object.keys(value).every(k => Object.hasOwn(rules, k))
    && Object.entries(rules).every(([k, check]) => check(value[k]));
}
const images: Rule = v => {
  if (!Array.isArray(v)) return false;
  if (v.length > MAX_USER_IMAGES) throw new MobileFailure("bad_request", `一条消息最多带 ${MAX_USER_IMAGES} 张图片`);
  return v.every(image => fields(image, { data: d => {
    if (typeof d !== "string" || !d.length) return false;
    if (d.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3)) throw new MobileFailure("bad_request", "图片太大，请压缩后重试");
    if (d.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(d)) throw new MobileFailure("bad_request", "图片编码无效");
    return true;
  } }));
};
const answers: Rule = v => Array.isArray(v) && v.length <= 100 && v.every(answer => fields(answer, {
  selected: s => Array.isArray(s) && s.length <= 100 && s.every(i => Number.isSafeInteger(i) && i >= 0),
  other: optional(text),
}));
const rules = {
  "sessions.list": {}, "session.unwatch": {},
  "session.open": key, "session.resume": key,
  "workspaces.recent": { serverId: id },
  "session.create": { serverId: id, workspace: v => typeof v === "string" && !!v && v.length <= 32767,
    text: v => text(v) && !!v.trim(), mode, model: v => v === "" || model(v), effort },
  "session.send": { ...key, text, images: optional(images), nextStepId: optional(v => v === "" || id(v)) },
  "session.interrupt": key, "session.continueTurn": key, "session.compact": key,
  "session.cancelQueued": { ...key, ticket: id }, "session.dismissSide": key,
  "session.decide": { ...tool, decision: v => ["allow", "deny", "always"].some(d => d === v) },
  "session.answer": { ...tool, answers }, "session.skipQuestion": tool,
  "session.reviewPlan": { ...tool, approved: v => typeof v === "boolean", comment: optional(text) },
  "session.setMode": { ...key, mode }, "session.setModel": { ...key, model: optional(model), effort: optional(effort) },
  "session.stopCommand": tool, "session.taskOutput": task, "session.stopTask": task,
  "session.wakeNow": key, "session.cancelWakeup": key,
} satisfies Record<MobileMethod, Record<string, Rule>>;

export function parseCall(frame: unknown): Call {
  if (!record(frame) || frame.type !== "call" || !Number.isSafeInteger(frame.id) || typeof frame.method !== "string" || !Object.hasOwn(rules, frame.method))
    throw new MobileFailure("bad_request", "未知的调用");
  const p = frame.params;
  if ((frame.method === "session.setMode" || frame.method === "session.create") && record(p) && p.mode === "bypass")
    throw new MobileFailure("forbidden", "手机上不能切到 bypass 模式");
  if (!fields(p, rules[frame.method as MobileMethod])) throw new MobileFailure("bad_request", "调用参数无效，请检查后重试");
  const call = frame as Call;
  if (call.method === "session.send" && !call.params.text.trim() && !call.params.images?.length) throw new MobileFailure("bad_request", "消息是空的");
  return call;
}
