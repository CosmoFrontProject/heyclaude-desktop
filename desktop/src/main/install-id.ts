import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { writePrivateAtomic } from "./state-files";

const INSTALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Issue #62: a random ID for this data directory, sent in hello. With `resumeTranscript.onlyIfOffline` the server
 * replaces a dropped session (still in its grace period) only when this same installation attached it last, so a
 * client that crashed or was killed gets its conversation back at once while another client's stays protected.
 * It is not a secret and proves nothing: onlyIfOffline is a courtesy between cooperating clients, not access control.
 * A file that cannot be read or written gives an ID for this run only (the old behaviour: wait out the grace period).
 */
export function loadInstallId(userData: string): string {
  const file = path.join(userData, "install-id");
  try {
    const saved = readFileSync(file, "utf8").trim();
    if (INSTALL_ID.test(saved)) return saved;
  } catch { /* missing or unreadable: make one */ }
  const id = randomUUID();
  try { writePrivateAtomic(file, id + "\n"); } catch { /* this run only */ }
  return id;
}
