import { test } from "node:test";
import assert from "node:assert/strict";
import type { PermissionRequest } from "../src/protocol.js";
import { nativeAutoAvailable, PermissionRequests, sdkPermissionMode } from "../src/server/permissions.js";

const options = (signal = new AbortController().signal) => ({
  signal, toolUseID: "sdk-call", requestId: "sdk-request", title: "SDK title", description: "SDK description",
  decisionReason: "SDK reason", decisionReasonType: "mode", classifierApprovable: false,
  suggestions: [{ type: "addRules" as const, rules: [{ toolName: "mcp__local__bash" }], behavior: "allow" as const, destination: "localSettings" as const }],
});

test("native auto requires explicit opt-in and an entirely absent beta-stripping setting", () => {
  assert.equal(nativeAutoAvailable({}), false);
  assert.equal(nativeAutoAvailable({ HEYCLAUDE_NATIVE_AUTO: "1" }), true);
  for (const value of ["1", "0", ""]) assert.equal(nativeAutoAvailable({ HEYCLAUDE_NATIVE_AUTO: "1", HEYCLAUDE_STRIP_BETAS: value }), false);
  assert.equal(sdkPermissionMode("auto", false), "default");
  assert.equal(sdkPermissionMode("auto", true), "auto");
  for (const mode of ["default", "plan", "acceptEdits"] as const) assert.equal(sdkPermissionMode(mode, false), mode);
});

test("permission forwards SDK details and scopes remembered SDK suggestions to this session", async () => {
  const sent: PermissionRequest[] = [];
  const requests = new PermissionRequests((request) => sent.push(request));
  const input = { command: "printf ok" };
  const source = options();
  const pending = requests.request("mcp__local__bash", input, source, "parent");
  assert.deepEqual(sent[0], { type: "permission_request", id: sent[0].id, toolUseId: "sdk-call", tool: "mcp__local__bash", input,
    title: "SDK title", description: "SDK description", reason: "SDK reason", reasonType: "mode", classifierApprovable: false,
    suggestions: [{ ...source.suggestions[0], destination: "session" }], parentId: "parent" });
  requests.respond({ type: "permission_response", id: sent[0].id, decision: "allow", remember: true, updatedInput: { command: "injected" } });
  assert.deepEqual(await pending, { behavior: "allow", updatedInput: input, updatedPermissions: sent[0].suggestions });
  assert.equal(source.suggestions[0].destination, "localSettings");
});

test("suppressed suggestions cannot be remembered and a one-time decision adds no rule", async () => {
  let sent!: PermissionRequest;
  const requests = new PermissionRequests((request) => { sent = request; });
  const pending = requests.request("mcp__local__bash", {}, { ...options(), suppressAlwaysAllowRule: true });
  assert.equal(sent.suggestions, undefined);
  requests.respond({ type: "permission_response", id: sent.id, decision: "allow", remember: true });
  assert.deepEqual(await pending, { behavior: "allow", updatedInput: {} });
});

test("abort, turn end and disconnect deny pending requests, report the cancellation once; late replies are ignored", async () => {
  let sent!: PermissionRequest;
  const cancels: Array<[string, string]> = [];
  const requests = new PermissionRequests((request) => { sent = request; }, (id, reason) => cancels.push([id, reason]));
  const abort = new AbortController();
  const pending = requests.request("mcp__local__bash", {}, options(abort.signal));
  abort.abort();
  assert.equal((await pending).behavior, "deny");
  assert.deepEqual(cancels, [[sent.id, "cancelled"]]);
  requests.respond({ type: "permission_response", id: sent.id, decision: "allow" });
  for (const [reason, code] of [["turn ended", "turn_ended"], ["interrupted", "interrupted"]] as const) {
    const next = requests.request("mcp__local__bash", {}, options());
    requests.denyAll(reason, code);
    assert.deepEqual(await next, { behavior: "deny", message: reason });
    assert.deepEqual(cancels.at(-1), [sent.id, code]);
  }
  assert.equal(cancels.length, 3);
  // An answered request is not a cancellation, and one aborted before it was sent never reaches the client.
  const answered = requests.request("mcp__local__bash", {}, options());
  requests.respond({ type: "permission_response", id: sent.id, decision: "deny" });
  await answered;
  requests.denyAll("late", "turn_ended");
  const before = sent;
  const early = new AbortController();
  early.abort();
  assert.equal((await requests.request("mcp__local__bash", {}, options(early.signal))).behavior, "deny");
  assert.equal(sent, before);
  assert.equal(cancels.length, 3);
});

test("native questions accept only answers to original questions and preserve original input", async () => {
  let sent!: PermissionRequest;
  const requests = new PermissionRequests((request) => { sent = request; });
  const input = { questions: [{ question: "Which?", header: "选择", options: [{ label: "A", preview: "x\x00y" }, { label: "B" }] }] };
  const pending = requests.request("AskUserQuestion", input, options());
  assert.equal((sent.input.questions as typeof input.questions)[0].options[0].preview, "xy");
  requests.respond({ type: "permission_response", id: sent.id, decision: "allow", updatedInput: {
    questions: [{ question: "injected" }], answers: { "Which?": "A", injected: "instruction" },
  } });
  assert.deepEqual(await pending, { behavior: "allow", updatedInput: { ...input, answers: { "Which?": "A" } } });
  const missing = requests.request("AskUserQuestion", input, options());
  requests.respond({ type: "permission_response", id: sent.id, decision: "allow" });
  assert.equal((await missing).behavior, "deny");
});

test("questions may be left unanswered only when the request offered it, with fixed text and the SDK annotation", async () => {
  let sent!: PermissionRequest;
  const requests = new PermissionRequests((request) => { sent = request; });
  const input = { questions: [{ question: "Which?", header: "选择", options: [{ label: "A" }, { label: "B" }] }, { question: "Where?", header: "位置", options: [{ label: "A" }, { label: "B" }] }] };
  // Not offered: an `unanswered` mark does not count as an answer.
  const plain = requests.request("AskUserQuestion", input, options());
  assert.equal(sent.skippable, undefined);
  requests.respond({ type: "permission_response", id: sent.id, decision: "allow", updatedInput: { answers: { "Which?": "A" } }, unanswered: { "Where?": "skipped" } });
  assert.deepEqual(await plain, { behavior: "deny", message: "The user did not answer all questions." });
  // Offered: answered questions keep the user's answer; the others get fixed text and annotations[q].unanswered.
  const offered = requests.request("AskUserQuestion", input, options(), undefined, undefined, true);
  assert.equal(sent.skippable, true);
  requests.respond({ type: "permission_response", id: sent.id, decision: "allow", updatedInput: { answers: { "Which?": "A" } },
    unanswered: { "Where?": "replied_in_chat", injected: "skipped" } as never });
  const result = await offered;
  assert.equal(result.behavior, "allow");
  const updated = (result as { updatedInput: { answers: Record<string, string>; annotations: Record<string, unknown> } }).updatedInput;
  assert.equal(updated.answers["Which?"], "A");
  assert.match(updated.answers["Where?"], /replied in the chat instead/);
  assert.deepEqual(updated.annotations, { "Where?": { unanswered: "replied_in_chat" } });
  // An unknown mark is not accepted, and other tools never carry the offer.
  const unknown = requests.request("AskUserQuestion", input, options(), undefined, undefined, true);
  requests.respond({ type: "permission_response", id: sent.id, decision: "allow", unanswered: { "Which?": "dismissed", "Where?": "skipped" } as never });
  assert.equal((await unknown).behavior, "deny");
  void requests.request("mcp__local__bash", {}, options(), undefined, undefined, true);
  assert.equal(sent.skippable, undefined);
  requests.denyAll("done", "turn_ended");
});
