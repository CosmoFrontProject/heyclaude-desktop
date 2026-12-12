// Composer logic that needs no DOM: what a paste of files means, and the / menu with the user's local skills in it.
import type { SlashCommandInfo } from "../../../../src/protocol";
import { rankCommands } from "./presentation";

const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;
const isImage = (file: { type: string; name: string }) => file.type.startsWith("image/") || IMAGE_FILE.test(file.name);

/**
 * The files of a paste. A file with a path on this computer was copied in Finder or Explorer: an image among them is
 * attached, any other file is handled like a dropped one (referenced when it is in the workspace, else offered for
 * copying). The clipboard then usually also carries the file's name as plain text, which is not pasted. Data without
 * a path (a screenshot, a picture copied in a browser) keeps the older rule: an image is attached only when the
 * clipboard has no plain text, since copying table cells also carries a picture of them; anything else is ignored.
 */
export function pastedFiles<F extends { type: string; name: string }>(data: { types: readonly string[]; files: ArrayLike<F> },
  pathOf: (file: F) => string): { images: F[]; files: F[] } {
  const hasText = data.types.includes("text/plain");
  const images: F[] = [], files: F[] = [];
  for (const file of Array.from(data.files)) {
    let onDisk = false;
    try { onDisk = !!pathOf(file); } catch { /* not a file of this computer */ }
    if (isImage(file)) { if (onDisk || !hasText) images.push(file); }
    else if (onDisk) files.push(file);
  }
  return { images, files };
}

/** An entry of the / menu; `local` marks a skill from this computer's ~/.claude/skills ("本机技能"). */
export interface SlashEntry extends SlashCommandInfo { local?: boolean }

/**
 * The / menu: Claude Code's commands as before, then the local skills that match, each ranked the same way. A skill
 * named like one of Claude Code's commands (or their aliases) is left out: typing that name runs the command.
 */
export function slashMenu(commands: readonly SlashCommandInfo[] | undefined, skills: ReadonlyArray<{ name: string; description?: string }> | undefined, query: string): SlashEntry[] {
  const own = rankCommands(commands ?? [], query);
  if (!skills?.length) return own;
  const taken = new Set((commands ?? []).flatMap((c) => [c.name, ...(c.aliases ?? [])]));
  const local = rankCommands(skills.filter((s) => !taken.has(s.name)).map((s) => ({ name: s.name, ...(s.description ? { description: s.description } : {}) })), query);
  return [...own, ...local.map((s) => ({ ...s, local: true }))];
}
