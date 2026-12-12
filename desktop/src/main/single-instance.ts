// One desktop process per data folder. A second launch hands over to the first one (which raises its window) and quits.
// Test runs (HEYCLAUDE_USER_DATA set) never request the lock, so they cannot take focus or the lock from a running client.

export interface SingleInstanceHost {
  requestSingleInstanceLock(): boolean;
  on(event: "second-instance", listener: () => void): unknown;
}

/** False when another instance already holds the lock; the caller must then quit without starting anything. */
export function claimSingleInstance(app: SingleInstanceHost, onSecondLaunch: () => void, options: { testing: boolean }): boolean {
  if (options.testing) return true;
  if (!app.requestSingleInstanceLock()) return false;
  app.on("second-instance", () => onSecondLaunch());
  return true;
}
