import type { SshConnection } from "../../shared/types";
import { envContent } from "./scripts";

export interface HostUse { profile: SshConnection; hostKey: string }

/** Compare exactly the configuration the remote restartDecision hashes. */
export function conflictingHostUse(target: HostUse, active: Iterable<HostUse>): HostUse | undefined {
  for (const other of active) {
    if (other.hostKey === target.hostKey && other.profile.id !== target.profile.id
      && envContent(other.profile) !== envContent(target.profile)) return other;
  }
}
