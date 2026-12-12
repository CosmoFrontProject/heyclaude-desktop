interface Target { meta: { id: string }; status: string }

/** Delayed UI actions keep their originating session even if the visible session changed. */
export function targetSession<T extends Target>(sessions: Iterable<T>, current: T | null, id?: string): T | null {
  const live = [...sessions];
  if (id === undefined) return current && live.includes(current) && current.status !== "closed" ? current : null;
  const session = live.find((candidate) => candidate.meta.id === id && candidate.status !== "closed");
  if (!session) throw new Error("会话已结束");
  return session;
}

/** Sidebar navigation reuses the existing connection; only an offline row takes the transcript path. */
export function selectConversation<T extends Target, S>(id: string, sessions: T[], load: (id: string) => S | null,
  show: (session: T) => void, resume: (saved: S) => void) {
  const running = sessions.find(s => s.meta.id === id && s.status !== "closed");
  if (running) return show(running);
  const saved = load(id);
  if (!saved) throw new Error("找不到这个会话");
  resume(saved);
}
