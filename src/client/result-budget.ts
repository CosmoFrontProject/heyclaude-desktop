// Adapted from clouddev-base src/tools/common.ts (MIT license).
// Original MIT copyright and permission notice: ./shell.ts.
// The character and UTF-8 byte budgets include every note around the result.
import { MAX_RESULT_CHARS, MAX_RESULT_BYTES, MAX_ERROR_RESULT_CHARS } from "../limits.js";
export { MAX_RESULT_CHARS, MAX_RESULT_BYTES, MAX_ERROR_RESULT_CHARS } from "../limits.js";

/** Cut between code points, never through a UTF-16 surrogate pair. */
export function clipStart(text: string, maxChars: number, maxBytes = Infinity): string {
  if (text.length <= maxChars && Buffer.byteLength(text) <= maxBytes) return text;
  let chars = 0, bytes = 0;
  for (const point of text) {
    const size = Buffer.byteLength(point);
    if (chars + point.length > maxChars || bytes + size > maxBytes) break;
    chars += point.length;
    bytes += size;
  }
  return text.slice(0, chars);
}

export function clipEnd(text: string, maxChars: number, maxBytes = Infinity): string {
  if (text.length <= maxChars && Buffer.byteLength(text) <= maxBytes) return text;
  let chars = 0, bytes = 0, start = text.length;
  while (start > 0) {
    const low = text.charCodeAt(start - 1), high = text.charCodeAt(start - 2);
    const size = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? 2 : 1;
    const pointBytes = Buffer.byteLength(text.slice(start - size, start));
    if (chars + size > maxChars || bytes + pointBytes > maxBytes) break;
    start -= size;
    chars += size;
    bytes += pointBytes;
  }
  return text.slice(start);
}

export function withinBudget(text: string, chars = MAX_RESULT_CHARS, bytes = MAX_RESULT_BYTES): boolean {
  return text.length <= chars && Buffer.byteLength(text) <= bytes;
}

/** Final executor guard; tools should paginate or choose useful output before reaching this. */
export function fitResult(text: string, hint: string, isError = false): string {
  const maxChars = isError ? MAX_ERROR_RESULT_CHARS : MAX_RESULT_CHARS;
  if (withinBudget(text, maxChars)) return text;
  const safeHint = clipStart(hint, 500, 1000);
  const room = 250 + safeHint.length;
  const byteRoom = 250 + Buffer.byteLength(safeHint);
  const head = clipStart(text, isError ? 2000 : maxChars - room, MAX_RESULT_BYTES - byteRoom);
  const tail = isError ? clipEnd(text.slice(head.length), maxChars - room - head.length, MAX_RESULT_BYTES - byteRoom - Buffer.byteLength(head)) : "";
  const omittedChars = text.length - head.length - tail.length;
  const omittedBytes = Buffer.byteLength(text) - Buffer.byteLength(head) - Buffer.byteLength(tail);
  const note = `[Result truncated: ${omittedChars} characters / ${omittedBytes} UTF-8 bytes omitted${isError ? " between the beginning and end" : " after this excerpt"}. ${safeHint}]\n`;
  return note + head + (tail ? "\n[… omitted …]\n" + tail : "");
}
