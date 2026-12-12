// Claude Code names each conversation itself: after a turn it appends an `ai-title` entry (a short summary) to the
// session's native transcript, and writes a newer one as the conversation goes on. The client shows it as the title
// the way Claude does, instead of the first message. Display data only.
import { closeSync, fstatSync, openSync, readSync, constants } from "node:fs";
import { cleanSessionTitle } from "../protocol.js";

/** The tail of the transcript that is searched: the latest entry is near the end. */
export const AI_TITLE_TAIL_BYTES = 1024 * 1024;

/** The newest `ai-title` in a transcript file, or undefined (none in the tail, unreadable, or not a regular file). */
export function latestAiTitle(file: string, tailBytes = AI_TITLE_TAIL_BYTES): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0) return undefined;
    const length = Math.min(st.size, tailBytes);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, st.size - length + read);
      if (n <= 0) break;
      read += n;
    }
    const lines = buffer.subarray(0, read).toString("utf8").split("\n");
    if (st.size > length) lines.shift(); // the first line may be cut
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes('"ai-title"')) continue;
      try {
        const entry = JSON.parse(line) as { type?: unknown; aiTitle?: unknown };
        if (entry?.type !== "ai-title") continue;
        const title = cleanSessionTitle(entry.aiTitle);
        if (title) return title;
      } catch { /* a line being written */ }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
