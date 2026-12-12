// Adapted from clouddev-base src/config.ts (MIT; see LICENSE.clouddev-base).
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

/** The caller creates the private parent directory. Flush both data and the rename. */
export function writeStateAtomic(file: string, data: string): void {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  // Exclusive creation prevents following a stale temporary symlink or inheriting its mode.
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, file);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* Preserve the original write error. */ }
    throw error;
  }
  const directory = openSync(path.dirname(file), "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

/** What writeStateAtomic creates next to `name` before renaming it into place. */
const temporaryOf = (name: string) => new RegExp(`^${name.replace(/\./g, "\\.")}\\.\\d+\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.tmp$`);

/**
 * Issue #72 D: a crash between creating and renaming leaves `<name>.<pid>.<uuid>.tmp` behind. Removes those for the
 * given state file name in `directory` older than `before`. Regular files only; links are never followed. Only these
 * leftovers: never a session record or anything else.
 */
export function removeStaleTemporaries(directory: string, name: string, before: number): number {
  const pattern = temporaryOf(name);
  let removed = 0;
  let names: string[];
  try { names = readdirSync(directory); } catch { return 0; }
  for (const entry of names) {
    if (!pattern.test(entry)) continue;
    const file = path.join(directory, entry);
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.mtimeMs >= before) continue;
      unlinkSync(file);
      removed++;
    } catch { /* already gone */ }
  }
  return removed;
}
