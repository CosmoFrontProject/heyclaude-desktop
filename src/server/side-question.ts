// `/btw` on the server (2026-11-27): one question answered beside a session, never inside it.
//
// The answer comes from the session's own Claude Code process, through the Agent SDK's `Query.askSideQuestion()`
// (control request `side_question`: Claude Code's own `/btw`). The method is NOT in sdk.d.ts: it is an internal API,
// pinned by test/sdk-guards.test.ts (guard 10) and re-checked against the real CLI by test/server-side-question.test.ts.
// What it does, measured with SDK 0.3.322 / CLI 2.1.322 (docs/details.md「旁路问题」):
//   - one extra model request with the conversation so far, the session's own system prompt, tool definitions and cache
//     markers (so it reads the conversation's prompt cache), plus a reminder that this reply has no tools, and the question;
//   - it runs beside a turn in progress (an unfinished tool call is closed with a placeholder result in that request only);
//   - nothing is written to the transcript and nothing of it reaches the next request of the conversation;
//   - no tool runs: a tool call in the model's reply is not executed, in any permission mode; the reply then comes back
//     marked `synthetic` with a fixed English sentence (an API failure also comes back that way, with upstream text);
//   - only the final text is returned: no streaming, no token counts. The request's tokens and cost are added to the
//     session's running totals, so they appear in the next turn's figures (server.ts marks that turn);
//   - an aborted `signal` sends `control_cancel_request`, and Claude Code closes the model request.
import { USER_MESSAGE_ID, type ServerMsg } from "../protocol.js";
import { MAX_SIDE_ANSWER_CHARS, MAX_SIDE_QUESTION_CHARS, type SideQuestionError } from "../side-question.js";
import { turnFailureCode } from "./turn-errors.js";

export type SideAnswer = Extract<ServerMsg, { type: "side_answer" }>;

export const SIDE_QUESTION_TIMEOUT_MS = 90_000;

/** What `askSideQuestion()` resolves with in SDK 0.3.322. null: Claude Code had no reply at all. */
export type NativeSideAnswer = { response?: unknown; synthetic?: unknown } | null;
export type NativeSideQuestion = (question: string, options?: { signal?: AbortSignal }) => Promise<NativeSideAnswer>;

/**
 * The live query's `askSideQuestion`, bound, or undefined when this SDK has no such method. Without it the server does
 * not declare `sideQuestion`, so clients do not offer `/btw`.
 */
export function nativeSideQuestion(q: unknown): NativeSideQuestion | undefined {
  if (!q || typeof q !== "object") return undefined;
  const method = (q as { askSideQuestion?: unknown }).askSideQuestion;
  return typeof method === "function" ? (question, options) => (method as NativeSideQuestion).call(q, question, options) : undefined;
}

const httpStatus = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
/** The fixed code for an upstream HTTP status; `fallback` when the status says nothing more specific. */
const statusCode = (status: number | undefined, fallback: SideQuestionError): SideQuestionError => {
  const code = turnFailureCode(undefined, status);
  return code === "turn_failed" ? fallback : code;
};

/**
 * A reply Claude Code wrote itself (`synthetic`): the model called a tool instead of answering, or the request failed.
 * Its text is never forwarded (it can quote the upstream error); only its fixed opening is read, for the code.
 */
export function syntheticFailure(response: unknown, retryStatus?: number): { error: SideQuestionError; status?: number } {
  const text = typeof response === "string" ? response : "";
  if (text.startsWith("(The model tried to call ")) return { error: "no_answer" };
  const status = httpStatus(Number(/^\(API error: (\d{3})\b/.exec(text)?.[1])) ?? retryStatus;
  return { error: statusCode(status, "failed"), ...(status ? { status } : {}) };
}

export interface SideQuestionDeps {
  /** The session's `askSideQuestion` (nativeSideQuestion of its live query); undefined: this SDK cannot answer one. */
  native(): NativeSideQuestion | undefined;
  timeoutMs?: number;
  /**
   * A model request was made for a question (it was answered, or abandoned while Claude Code was working on it). Its
   * tokens and cost are in the session's running totals: the next turn's figures include them.
   */
  counted?(): void;
  /** Metadata for the server event log: how it ended and how long it took. Never the question or the answer. */
  log?(outcome: "answered" | "cancelled" | SideQuestionError, durationMs: number): void;
}

interface Run { id: string; abort: AbortController; began: number; timer?: NodeJS.Timeout; retryStatus?: number }

/** One session's side questions: at most one at a time. */
export class SideQuestions {
  private current?: Run;
  private closed = false;
  constructor(private deps: SideQuestionDeps) {}

  /** Whether this session can answer side questions at all (decides the `sideQuestion` capability). */
  get available() { return !this.closed && !!this.deps.native(); }
  get running() { return !!this.current; }

  /**
   * Answers `text` through `reply`: exactly one `done` message with the answer or a fixed code, or nothing at all when
   * the question is cancelled first. `reply` goes to the connection that asked; the caller cancels the question when
   * that connection is gone.
   */
  ask(id: unknown, text: unknown, reply: (answer: SideAnswer) => void): void {
    if (this.closed || typeof id !== "string" || !USER_MESSAGE_ID.test(id)) return;
    const refuse = (error: SideQuestionError) => { this.deps.log?.(error, 0); reply({ type: "side_answer", id, done: true, error }); };
    const question = typeof text === "string" ? text.trim() : "";
    if (!question || question.length > MAX_SIDE_QUESTION_CHARS) { refuse("invalid"); return; }
    if (this.current) { refuse("busy"); return; }
    const native = this.deps.native();
    if (!native) { refuse("failed"); return; }
    const run: Run = { id, abort: new AbortController(), began: performance.now() };
    this.current = run;
    // Ends the run once: later calls (a late answer after a timeout or a cancel) do nothing.
    const finish = (outcome: "answered" | "cancelled" | SideQuestionError, answer?: Omit<SideAnswer, "type" | "id" | "done">) => {
      if (this.current !== run) return false;
      this.current = undefined;
      clearTimeout(run.timer);
      this.deps.log?.(outcome, Math.round(performance.now() - run.began));
      if (answer) reply({ type: "side_answer", id, done: true, ...answer });
      return true;
    };
    run.timer = setTimeout(() => {
      // Claude Code retries a failing request for minutes; what it last reported says more than "timeout".
      const error = statusCode(run.retryStatus, "timeout");
      if (!finish(error, { error, ...(run.retryStatus && error !== "timeout" ? { status: run.retryStatus } : {}) })) return;
      this.deps.counted?.();
      run.abort.abort();
    }, this.deps.timeoutMs ?? SIDE_QUESTION_TIMEOUT_MS);
    run.timer.unref();
    run.abort.signal.addEventListener("abort", () => {
      // Cancelled (the card was closed, the connection or the session went away): nothing is sent.
      if (finish("cancelled")) this.deps.counted?.();
    }, { once: true });
    let asked: Promise<NativeSideAnswer>;
    try { asked = Promise.resolve(native(question, { signal: run.abort.signal })); }
    catch { finish("failed", { error: "failed" }); return; }
    asked.then((answer) => {
      if (this.current !== run) return; // already timed out or cancelled: a late answer is dropped
      this.deps.counted?.();
      const text = answer && answer.synthetic !== true && typeof answer.response === "string" ? answer.response : "";
      if (text.trim()) { finish("answered", { text: text.slice(0, MAX_SIDE_ANSWER_CHARS) }); return; }
      const failure = answer ? syntheticFailure(answer.response, run.retryStatus) : { error: "failed" as const };
      finish(failure.error, failure);
    }, () => {
      // The query was closed, Claude Code exited, or it refused the request. The error's text is never forwarded.
      finish("failed", { error: "failed" });
    });
  }

  /**
   * A `system/control_request_progress` message of the session's stream. Only side questions produce them (SDK 0.3.322),
   * and this session has at most one in flight: an `api_retry` tells which HTTP status Claude Code is retrying.
   */
  progress(message: unknown) {
    const m = message as { status?: unknown; error_status?: unknown } | undefined;
    if (!this.current || m?.status !== "api_retry") return;
    const status = httpStatus(m.error_status);
    if (status) this.current.retryStatus = status;
  }

  /**
   * The user closed the card, or the connection went away: the answer is dropped and Claude Code is told to stop
   * (`control_cancel_request`; it closes the model request). What the request cost up to then is still charged.
   */
  cancel(id?: string): void {
    const run = this.current;
    if (!run || (id !== undefined && run.id !== id)) return;
    run.abort.abort();
  }

  /** The session ends: the running question is cancelled and no further one is taken. */
  close(): void {
    this.cancel();
    this.closed = true;
  }
}
