// Issue #72 C: text the user approves on a card (a command, a URL, a diff, a scheduled prompt) shows each control
// character and bidirectional override spelled out, as the terminal client does (src/client/shell.ts visibleControls),
// so what the card reads is what would run: a right-to-left override cannot reorder `rm -rf ~ #` into something else.

/**
 * C0 controls other than tab and newline, DEL, the C1 range, the bidirectional embeddings, overrides and isolates,
 * and the invisible direction marks (LRM, RLM, ALM).
 */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f؜‎‏‪-‮⁦-⁩]/g;

export function visibleControls(text: string): string {
  return text.replace(CONTROL, (c) => {
    const code = c.charCodeAt(0);
    return code === 0x0d ? "\\r" : code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16)}`;
  });
}
