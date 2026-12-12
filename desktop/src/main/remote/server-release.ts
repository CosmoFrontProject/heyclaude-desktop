// Issue #15 item 6: managed servers only move forward. A release build's server version starts with its release
// number (scripts/build-server.mjs: r<YYYYMMDDNN>-<package version>-<content hash>); during a staged rollout two
// clients of different releases share one server, and the older one must not swap the server back. It keeps the
// newer server and talks to it through protocol negotiation (PROTOCOL_VERSION, ready.capabilities); a server that
// is too new for it refuses with version_mismatch and says to upgrade the client.
import type { Isolation } from "../../shared/types";

/** The release number in a server version, 0 for builds without one (npm run dev, older releases). */
export function serverRelease(version: string | undefined | null): number {
  const m = /^r([1-9][0-9]{0,9})-/.exec(version ?? "");
  return m ? Number(m[1]) : 0;
}

/** Whether `running` is a newer release than `ours` (equal or unnumbered builds: no). */
export const newerServer = (running: string | undefined, ours: string) => serverRelease(running) > serverRelease(ours);

/**
 * Which server version to run on a host whose `current` link names `installedDir` (`<version>` for direct runs,
 * `<version>-c` for the container mode): the installed one when it is a newer release for the same run mode
 * (nothing to deploy), otherwise ours (deployed when it is not the installed one). Switching run modes deploys ours:
 * this client has no newer bundle to install in the other mode. `forceOwn` (dev builds, HEYCLAUDE_FORCE_SERVER_DEPLOY=1)
 * always uses ours.
 */
export function chooseServerVersion(ours: string, installedDir: string | null | undefined, isolation: Isolation, forceOwn = false): { version: string; deploy: boolean } {
  const suffix = isolation === "container" ? "-c" : "";
  if (installedDir === ours + suffix) return { version: ours, deploy: false };
  const installed = !installedDir ? undefined : suffix ? (installedDir.endsWith("-c") ? installedDir.slice(0, -2) : undefined) : (installedDir.endsWith("-c") ? undefined : installedDir);
  if (!forceOwn && installed && newerServer(installed, ours)) return { version: installed, deploy: false };
  return { version: ours, deploy: true };
}
