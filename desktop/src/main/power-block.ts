import type { ConnStatus } from "../shared/types";

export interface PowerSession {
  meta: { taskId?: string };
  status: ConnStatus;
  hasPendingWork: boolean;
  needsInput: boolean;
  /** A turn the server is still running, also while reconnecting (LiveSession.turnRunning). */
  turnRunning?: boolean;
  offlineAt?: number;
}

/** The server's default HEYCLAUDE_BUSY_GRACE_SECONDS: how long it keeps a running turn for a client that went away. */
export const BUSY_GRACE_MS = 2 * 3600_000;

/**
 * Whether a session holds the machine awake: an unattended run, background work or a wakeup still to come, or a turn
 * the agent is still doing. A turn that waits for the user's answer makes no progress while the Mac sleeps, so it
 * does not count.
 */
export function sessionKeepsAwake(session: PowerSession, completedRun = false, now = Date.now()): boolean {
  if (session.status === "closed") return false;
  if ((session.meta.taskId && !completedRun) || session.hasPendingWork) return true;
  // Issue #72 B: a turn still running on the server while the connection is being restored (a short network drop
  // while the user is away). Not longer than the server keeps such a turn.
  if (session.status === "reconnecting" && session.turnRunning && !session.needsInput) {
    return session.offlineAt === undefined || now - session.offlineAt < BUSY_GRACE_MS;
  }
  return session.status === "busy" && !session.needsInput;
}
