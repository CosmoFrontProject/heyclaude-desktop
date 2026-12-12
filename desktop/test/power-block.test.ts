import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LiveSession, type SessionSocket } from "../src/main/session";
import { sessionKeepsAwake, type PowerSession } from "../src/main/power-block";
import { Socket } from "./session-socket";

const idle: PowerSession = { meta: {}, status: "ready", hasPendingWork: false, needsInput: false };

test("a busy turn keeps the machine awake, but a turn waiting on the user does not", () => {
  assert.equal(sessionKeepsAwake(idle), false);
  assert.equal(sessionKeepsAwake({ ...idle, status: "busy" }), true);
  assert.equal(sessionKeepsAwake({ ...idle, status: "busy", needsInput: true }), false);
  assert.equal(sessionKeepsAwake({ ...idle, status: "connecting" }), false);
  assert.equal(sessionKeepsAwake({ ...idle, status: "closed" }), false);
});

test("scheduled runs and pending background work keep the machine awake as before", () => {
  assert.equal(sessionKeepsAwake({ ...idle, meta: { taskId: "daily" } }), true);
  assert.equal(sessionKeepsAwake({ ...idle, meta: { taskId: "daily" } }, true), false);
  assert.equal(sessionKeepsAwake({ ...idle, meta: { taskId: "daily" }, needsInput: true }), true);
  assert.equal(sessionKeepsAwake({ ...idle, hasPendingWork: true }), true);
  assert.equal(sessionKeepsAwake({ ...idle, meta: { taskId: "daily" }, status: "closed" }), false);
});

test("a live session follows its own status and approval state", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-power-"));
  const socket = new Socket();
  const session = new LiveSession({
    serverUrl: "ws://unused.invalid", token: "test-placeholder", apiKey: "test-placeholder",
    model: "test", mode: "ask",
  }, root, { item() {}, status() {}, saved() {} }, () => socket as unknown as SessionSocket);
  try {
    socket.receive({ type: "ready", secret: "test-secret", resumed: false, nativeAuto: false, sessionId: "power-session", model: "test" });
    session.sendUser("检查一下");
    assert.equal(sessionKeepsAwake(session), true);
    socket.receive({ type: "permission_request", id: "perm-power", toolUseId: "power-bash", tool: "mcp__local__bash", input: { command: "echo waiting" } });
    for (let i = 0; i < 100 && !session.needsInput; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(session.needsInput, true);
    assert.equal(sessionKeepsAwake(session), false, "waiting for approval does not hold the machine awake");
    session.decide("power-bash", "deny");
    assert.equal(sessionKeepsAwake(session), true, "the turn is still busy after the decision");
    socket.receive({ type: "turn_end", subtype: "success" });
    assert.equal(sessionKeepsAwake(session), false);
  } finally {
    await session.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("issue #72 B: a turn still running on the server keeps the machine awake while the connection is restored, up to the server's grace", () => {
  const now = 10 * 3600_000;
  const offline = { ...idle, status: "reconnecting" as const, turnRunning: true, offlineAt: now - 60_000 };
  assert.equal(sessionKeepsAwake(offline, false, now), true);
  assert.equal(sessionKeepsAwake({ ...offline, turnRunning: false }, false, now), false, "an idle session that went offline does not");
  assert.equal(sessionKeepsAwake({ ...offline, needsInput: true }, false, now), false);
  assert.equal(sessionKeepsAwake({ ...offline, offlineAt: now - 3 * 3600_000 }, false, now), false, "not past the server's 2-hour grace");
});
