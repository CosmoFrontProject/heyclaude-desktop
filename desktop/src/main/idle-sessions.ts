// Live sessions that have sat idle for a while give their server memory back: the Claude CLI on the server stops,
// the record stays, and opening the session again resumes it from the transcript. Fixed at 5 minutes, which is also
// how long the model's prompt cache lives, so resuming after that costs about what continuing would have.
export const IDLE_DISCONNECT_MS = 5 * 60_000;

export interface IdleCandidate {
  status: string;
  needsInput: boolean;
  hasPendingWork: boolean;
  hasActivePeer?: boolean;
  hasHeldPeerMessages?: boolean;
}

/**
 * Which sessions to disconnect now. Never the one on screen, never one that is working (a turn, a question or
 * approval waiting, background commands, monitors, events or a wakeup), and only after IDLE_DISCONNECT_MS without
 * any activity. A session never seen active counts from when it was first seen.
 */
export function idleSessionsToDisconnect<T extends IdleCandidate>(sessions: Iterable<T>, onScreen: ReadonlySet<T> | null,
  lastActive: (session: T) => number | undefined, now: number, limit = IDLE_DISCONNECT_MS): T[] {
  const result: T[] = [];
  for (const session of sessions) {
    if (onScreen?.has(session)) continue;
    if (session.status !== "ready" || session.needsInput || session.hasPendingWork || session.hasActivePeer || session.hasHeldPeerMessages) continue;
    const since = lastActive(session);
    if (since !== undefined && now - since >= limit) result.push(session);
  }
  return result;
}
