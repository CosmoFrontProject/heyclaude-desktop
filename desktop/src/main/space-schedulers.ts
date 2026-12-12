import type { Scheduler } from "./scheduler";

export function syncSpaceSchedulers(schedulers: Map<string, Scheduler>, connections: { id: string }[], makeScheduler: (id: string) => Scheduler, intervalMs?: number) {
  for (const [id, scheduler] of schedulers) {
    if (connections.some(c => c.id === id)) continue;
    scheduler.stopTimer();
    schedulers.delete(id);
  }
  for (const { id } of connections) {
    if (schedulers.has(id)) continue;
    const scheduler = makeScheduler(id);
    schedulers.set(id, scheduler);
    if (intervalMs !== undefined) scheduler.startTimer(intervalMs);
  }
}
