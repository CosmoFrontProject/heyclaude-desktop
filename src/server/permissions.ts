import { parseQuestions } from "../client/interactions.js";
import { randomUUID } from "node:crypto";
import type { CanUseTool, PermissionResult, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";
import type { CancelReason, ClientMsg, PermissionMode, PermissionRequest, Unanswered } from "../protocol.js";

type Options = Parameters<CanUseTool>[2] & { decisionReasonType?: string; classifierApprovable?: boolean; classifier_approvable?: boolean };
type Response = Extract<ClientMsg, { type: "permission_response" }>;

export function nativeAutoAvailable(env: NodeJS.ProcessEnv): boolean {
  return env.HEYCLAUDE_STRIP_BETAS === undefined && env.HEYCLAUDE_NATIVE_AUTO === "1";
}

export function sdkPermissionMode(mode: PermissionMode, nativeAuto: boolean): PermissionMode {
  return mode === "auto" && !nativeAuto ? "default" : mode;
}

/**
 * What the model reads for a question the user left unanswered (issue #17). The SDK keeps `annotations[q].unanswered`
 * from the model, so the answer text says it. Fixed text: nothing the user or the model wrote.
 */
const UNANSWERED_TEXT: Record<Unanswered, string> = {
  skipped: "(The user skipped this question without answering. Do not treat this as approval of anything.)",
  replied_in_chat: "(The user did not answer here and replied in the chat instead; read their next message.)",
};

/** Pending SDK requests, not a second permission store. Remembered rules live only in the SDK. */
export class PermissionRequests {
  private pending = new Map<string, { tool: string; parentId?: string; finish(response?: Response, reason?: string, cancel?: CancelReason): void }>();

  /** `cancelled` hears about every request that ends without the client's answer (abort, turn end, interrupt). */
  constructor(private emit: (request: PermissionRequest) => void, private cancelled: (id: string, reason: CancelReason) => void = () => {}) {}

  /** `skippable`: AskUserQuestion may come back with questions marked unanswered (the CLI declared the capability). */
  request(tool: string, input: Record<string, unknown>, options: Options, parentId?: string, plan?: string, skippable = false): Promise<PermissionResult> {
    const displayInput = tool === "AskUserQuestion" ? { ...input, questions: parseQuestions(input) } : input;
    const id = randomUUID();
    const suggestions: PermissionUpdate[] | undefined = options.suppressAlwaysAllowRule ? undefined
      : options.suggestions?.map((update) => ({ ...update, destination: "session" }));
    const classifierApprovable = options.classifierApprovable ?? options.classifier_approvable;
    return new Promise((resolve) => {
      const abort = () => finish(undefined, "Permission request cancelled.", "cancelled");
      const finish = (response?: Response, reason = "Permission request cancelled.", cancel?: CancelReason) => {
        if (!this.pending.delete(id)) return;
        options.signal.removeEventListener("abort", abort);
        if (cancel) this.cancelled(id, cancel);
        if (response?.decision !== "allow") {
          resolve({ behavior: "deny", message: response?.message || reason });
          return;
        }
        let updatedInput = input;
        if (tool === "AskUserQuestion") {
          const supplied = response.updatedInput?.answers;
          const questions = Array.isArray(input.questions) ? input.questions : [];
          const marks = skippable && response.unanswered && typeof response.unanswered === "object" ? response.unanswered : {};
          const annotations: Record<string, { unanswered: Unanswered }> = {};
          const answers = questions.flatMap((question) => {
            const key = typeof question?.question === "string" ? question.question : "";
            const answer = supplied && typeof supplied === "object" && Object.hasOwn(supplied, key)
              ? (supplied as Record<string, unknown>)[key] : undefined;
            if (key && typeof answer === "string" && answer.trim()) return [[key, answer] as const];
            const how = key && Object.hasOwn(marks, key) ? (marks as Record<string, unknown>)[key] : undefined;
            if (how !== "skipped" && how !== "replied_in_chat") return [];
            annotations[key] = { unanswered: how };
            return [[key, UNANSWERED_TEXT[how]] as const];
          });
          if (!questions.length || answers.length !== questions.length) {
            resolve({ behavior: "deny", message: "The user did not answer all questions." });
            return;
          }
          const previous = input.annotations && typeof input.annotations === "object" ? input.annotations as Record<string, unknown> : {};
          updatedInput = { ...input, answers: Object.fromEntries(answers),
            ...(Object.keys(annotations).length ? { annotations: { ...previous, ...annotations } } : {}) };
        }
        resolve({ behavior: "allow", updatedInput,
          ...(response.remember && suggestions?.length ? { updatedPermissions: suggestions } : {}) });
      };
      this.pending.set(id, { tool, parentId, finish });
      options.signal.addEventListener("abort", abort, { once: true });
      if (options.signal.aborted) { this.pending.delete(id); options.signal.removeEventListener("abort", abort); resolve({ behavior: "deny", message: "Permission request cancelled." }); return; }
      this.emit({ type: "permission_request", id, toolUseId: options.toolUseID, tool, input: displayInput,
        ...(options.title ? { title: options.title } : {}),
        ...(options.description ? { description: options.description } : {}),
        ...(options.decisionReason ? { reason: options.decisionReason } : {}),
        ...(options.decisionReasonType ? { reasonType: options.decisionReasonType } : {}),
        ...(suggestions?.length ? { suggestions } : {}),
        ...(typeof classifierApprovable === "boolean" ? { classifierApprovable } : {}),
        ...(parentId ? { parentId } : {}),
        ...(plan ? { plan } : {}),
        ...(skippable && tool === "AskUserQuestion" ? { skippable: true } : {}),
      });
    });
  }

  tool(id: string) { return this.pending.get(id)?.tool; }
  respond(response: Response) { this.pending.get(response.id)?.finish(response, "The user denied this tool call."); }
  /** `keep`: requests of a caller that outlives the turn (a running background worker, by its parentId) stay open. */
  denyAll(reason: string, cancel: CancelReason, keep?: (parentId: string | undefined) => boolean) {
    for (const request of [...this.pending.values()]) if (!keep?.(request.parentId)) request.finish(undefined, reason, cancel);
  }
}
