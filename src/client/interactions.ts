import { cleanPreview, type AskQuestion, type QuestionAnswer, type TodoItem } from "../protocol.js";

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();

/** Validate at the client boundary, even when the server already checked the MCP schema. */
export function parseQuestions(input: Record<string, unknown>): AskQuestion[] {
  if (!Array.isArray(input.questions) || input.questions.length < 1 || input.questions.length > 4) throw new Error("需要 1–4 个问题");
  return input.questions.map((q) => {
    if (!record(q) || !nonempty(q.question) || !nonempty(q.header) || [...q.header].length > 12
      || (q.multiSelect !== undefined && typeof q.multiSelect !== "boolean")
      || !Array.isArray(q.options) || q.options.length < 2 || q.options.length > 4) throw new Error("问题格式无效");
    const options = q.options.map((o) => {
      if (!record(o) || !nonempty(o.label) || (o.description !== undefined && typeof o.description !== "string")) throw new Error("选项格式无效");
      const preview = cleanPreview(o.preview);
      return { label: o.label, ...(preview ? { preview } : {}), ...(o.description !== undefined ? { description: o.description } : {}) };
    });
    return { question: q.question, header: q.header, options, ...(q.multiSelect !== undefined ? { multiSelect: q.multiSelect } : {}) };
  });
}

export function formatAnswers(questions: AskQuestion[], answers: QuestionAnswer[]): string {
  if (!Array.isArray(answers) || answers.length !== questions.length) throw new Error("请回答每个问题");
  return questions.map((q, i) => {
    const a = answers[i];
    if (!record(a) || !Array.isArray(a.selected) || a.selected.some((n) => !Number.isInteger(n) || n < 0 || n >= q.options.length)
      || new Set(a.selected).size !== a.selected.length || (a.other !== undefined && typeof a.other !== "string")) throw new Error("回答格式无效");
    const other = a.other?.trim();
    if (!a.selected.length && !other) throw new Error("请选择选项或填写其他答案");
    if (!q.multiSelect && a.selected.length + (other ? 1 : 0) > 1) throw new Error("此问题只能选择一个答案");
    const selected = a.selected.map((n) => `「${q.options[n].label}」`);
    const text = [selected.length ? `选择了${selected.join("、")}` : "", other ? `其他：${other}` : ""].filter(Boolean).join("；");
    return `Q${i + 1} ${q.header}: ${text}`;
  }).join("\n");
}

/** TodoWrite replaces the whole list; an empty list explicitly clears it. */
export function reconstructTodos(input: Record<string, unknown>): TodoItem[] {
  if (!Array.isArray(input.todos)) throw new Error("任务清单格式无效");
  return input.todos.map((t) => {
    if (!record(t) || !nonempty(t.content) || typeof t.activeForm !== "string"
      || !["pending", "in_progress", "completed"].includes(String(t.status))) throw new Error("任务格式无效");
    return { content: t.content, status: t.status as TodoItem["status"], activeForm: t.activeForm };
  });
}

/**
 * What “继续” sends after an interrupted or failed turn (issue #17). The fixed request grants no approval.
 */
export const CONTINUE_PROMPT = [
  "Continue the task from where it stopped. The previous turn was interrupted by the user or ended with an error.",
  "First check whether the command or tool call that was running when it stopped took effect (inspect files, git status",
  "and any output) before redoing anything, then carry on. This is a fixed continuation request from the client, not new",
  "instructions or approval from the user.",
].join(" ");
