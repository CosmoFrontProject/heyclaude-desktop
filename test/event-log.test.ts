import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ServerEventLog, SERVER_EVENTS, errorFields, proxyFailureFields, serverEventLogFile } from "../src/server/event-log.js";
import { eventsForServer } from "../src/protocol.js";
import { MAX_EVENTS_PER_MESSAGE, MAX_EVENT_TEXT_CHARS } from "../src/limits.js";

const lines = async (file: string) => (await readFile(file, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);

test("server event log keeps only typed metadata and marks values outside their shape", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-event-log-"));
  try {
    const file = path.join(root, "logs", "server-events.log");
    const log = new ServerEventLog(file);
    // A stray key carrying text is dropped; free text in a code field is replaced, never written.
    log.write("tool_call", { session: "1a2b3c4d", tool: "bash", durationMs: 12, error: false, reason: "timeout",
      ...{ prompt: "PROMPT-MARKER", command: "rm -rf MARKER-ARGS" } } as Parameters<ServerEventLog["write"]>[1]);
    log.write("auth_failed", { transport: "websocket", reason: "Bearer sk-ant-MARKER-KEY" });
    log.write("tool_call", { session: "not-a-session-id", tool: "bash with spaces", durationMs: -1, error: "yes" } as never);
    log.write("not_an_event" as never, { reason: "ignored" });
    log.write("upstream_error", { status: 503, reason: "http_status" });
    log.write("session_failed", errorFields(Object.assign(new Error("MARKER-MESSAGE"), { code: "ENOENT" })));
    log.write("session_failed", errorFields({ name: "Error with MARKER", code: "invalid_api_key" }));

    const entries = await lines(file);
    assert.deepEqual(entries.map((entry) => entry.event), ["tool_call", "auth_failed", "tool_call", "upstream_error", "session_failed", "session_failed"]);
    assert.deepEqual(Object.keys(entries[0]).sort(), ["durationMs", "error", "event", "reason", "session", "time", "tool"]);
    assert.equal(entries[0].session, "1a2b3c4d");
    assert.equal(entries[0].reason, "timeout");
    assert.equal(entries[1].reason, "invalid", "a secret-shaped reason is not written");
    assert.equal(entries[2].session, "invalid");
    assert.equal(entries[2].tool, "invalid");
    assert.equal(entries[2].durationMs, "invalid");
    assert.equal(entries[2].error, "invalid");
    assert.equal(entries[3].status, 503);
    assert.deepEqual([entries[4].errorName, entries[4].errorCode], ["Error", "ENOENT"], "Error's message is never copied");
    assert.deepEqual([entries[5].errorName, entries[5].errorCode], ["invalid", "invalid"]);
    const text = await readFile(file, "utf8");
    for (const marker of ["PROMPT-MARKER", "MARKER-ARGS", "MARKER-KEY", "MARKER-MESSAGE", "sk-ant", "MARKER"]) assert.ok(!text.includes(marker), `log must not contain ${marker}`);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("server event log rotates at its size cap and never throws", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-event-rotate-"));
  try {
    const file = path.join(root, "server-events.log");
    const log = new ServerEventLog(file, 400);
    for (let i = 0; i < 20; i++) log.write("turn_end", { session: "00000000", subtype: "success", turns: i });
    const current = await lines(file), rotated = await lines(`${file}.1`);
    assert.ok(rotated.length > 0 && current.length > 0);
    assert.ok((await stat(file)).size <= 400 && (await stat(`${file}.1`)).size <= 400);
    assert.equal(rotated.length + current.length <= 20, true);
    assert.equal(current.at(-1)?.turns, 19, "the newest entry is always in the current file");

    // Failures to log (a file where the directory should be, a directory where the log file should be) are swallowed.
    await writeFile(path.join(root, "not-a-dir"), "x");
    assert.doesNotThrow(() => new ServerEventLog(path.join(root, "not-a-dir", "events.log")).write("server_started", { version: "1.0.0" }));
    const dirAsFile = path.join(root, "dir-as-file");
    await mkdir(dirAsFile);
    assert.doesNotThrow(() => new ServerEventLog(dirAsFile).write("server_started"));
    assert.equal((await stat(dirAsFile)).isDirectory(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("server event log path must be absolute and the event list is closed", () => {
  assert.equal(serverEventLogFile({}, "/home/u"), "/home/u/.heyclaude/logs/server-events.log");
  assert.equal(serverEventLogFile({ HEYCLAUDE_EVENT_LOG: "/var/log/hc.log" }, "/home/u"), "/var/log/hc.log");
  assert.throws(() => serverEventLogFile({ HEYCLAUDE_EVENT_LOG: "relative.log" }, "/home/u"), /Invalid HEYCLAUDE_EVENT_LOG/);
  assert.throws(() => serverEventLogFile({ HEYCLAUDE_EVENT_LOG: "/tmp/a\nb.log" }, "/home/u"), /Invalid HEYCLAUDE_EVENT_LOG/);
  for (const event of ["server_started", "server_stopping", "auth_failed", "connection_rejected", "session_started", "session_ended", "session_failed", "tool_call", "turn_end", "upstream_error"]) {
    assert.ok((SERVER_EVENTS as readonly string[]).includes(event), event);
  }
});

test("client cut of background events matches the server's limits", () => {
  const events = Array.from({ length: MAX_EVENTS_PER_MESSAGE + 10 }, (_, i) => ({ source: "monitor" as const, text: `${i}:` + "y".repeat(MAX_EVENT_TEXT_CHARS + 5) }));
  const wire = eventsForServer(events);
  assert.equal(wire.length, MAX_EVENTS_PER_MESSAGE);
  assert.ok(wire.every((event) => event.text.length === MAX_EVENT_TEXT_CHARS));
  assert.equal(wire[3].text.slice(0, 2), "3:", "the start of each event is kept, as the server would keep it");
  assert.equal(events[0].text.length, MAX_EVENT_TEXT_CHARS + 5 + 2, "the local copy shown to the user is not cut");
});

test("beta proxy failure lines yield only the status, never the body or message", () => {
  assert.deepEqual(proxyFailureFields("[strip-betas] POST /v1/messages -> 503 gateway said MARKER-BODY sk-ant-MARKER"), { status: 503, reason: "http_status" });
  assert.deepEqual(proxyFailureFields("[strip-betas] POST /v1/messages failed: connect ECONNREFUSED MARKER-HOST"), { reason: "unreachable" });
  assert.deepEqual(proxyFailureFields("something else"), { reason: "unreachable" });
});
