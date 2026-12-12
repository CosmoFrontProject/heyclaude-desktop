/** The turn error codes a failed `result` can get (see TURN_ERROR_CODES in protocol.ts). */
export type TurnFailureCode = "auth_failed" | "rate_limited" | "overloaded" | "turn_failed";

/**
 * Why a turn failed (issue #22), from what Claude Code reports: the fixed error type on the turn's assistant message
 * (SDKAssistantMessageError) and the result's `api_error_status`. Neither carries response text, credentials or the
 * user's words; the result's `errors` and `result` strings are never read here.
 */
const AUTH_ERRORS = new Set(["authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required", "cloud_credential_error"]);

export function turnFailureCode(assistantError: unknown, status: unknown): TurnFailureCode {
  const http = typeof status === "number" && Number.isInteger(status) ? status : undefined;
  if (typeof assistantError === "string" && AUTH_ERRORS.has(assistantError) || http === 401 || http === 403) return "auth_failed";
  if (assistantError === "rate_limit" || http === 429) return "rate_limited";
  if (assistantError === "overloaded" || http === 529) return "overloaded";
  return "turn_failed";
}

export const TURN_FAILURE_MESSAGES: Record<TurnFailureCode, string> = {
  auth_failed: "The model API rejected the credentials; the turn did not complete.",
  rate_limited: "The model API rate-limited this request; the turn did not complete.",
  overloaded: "The model API is overloaded; the turn did not complete.",
  turn_failed: "The agent could not complete this turn.",
};
