// edit_file replacement planning, shared by the executor and the desktop preview so both agree exactly.
// Input is either one { old_string, new_string, replace_all? } or edits: [{ old_string, new_string, replace_all? }, ...].
// Every edit is matched against the original text; ranges must not overlap, and nothing changes unless all match.
import { MAX_EDITS_PER_CALL } from "../limits.js";

export interface EditSpec { old_string: string; new_string: string; replace_all?: boolean }
/** start/end index the LF-normalized original; text is the LF-normalized replacement. */
export interface EditRange { start: number; end: number; text: string }
export type EditPlan = { ok: true; content: string; replacements: number; edits: number; ranges: EditRange[] } | { ok: false; error: string };

const normalize = (text: string) => text.replace(/\r\n/g, "\n");

/** Validate the input shape; returns the list of edits or an error message. */
export function editSpecs(input: Record<string, unknown>): EditSpec[] | string {
  const single = input.old_string !== undefined || input.new_string !== undefined || input.replace_all !== undefined;
  if (input.edits !== undefined) {
    if (single) return "Use either old_string/new_string (one replacement) or edits (several), not both.";
    if (!Array.isArray(input.edits) || !input.edits.length) return "edits must be a non-empty array of { old_string, new_string, replace_all? }.";
    if (input.edits.length > MAX_EDITS_PER_CALL) return `edits has ${input.edits.length} entries; at most ${MAX_EDITS_PER_CALL} are allowed in one call.`;
  }
  const list = (input.edits ?? [input]) as unknown[];
  const specs: EditSpec[] = [];
  for (const [index, raw] of list.entries()) {
    const label = input.edits === undefined ? "" : `edits[${index}].`;
    const edit = (raw ?? {}) as Record<string, unknown>;
    if (typeof edit.old_string !== "string" || !edit.old_string || typeof edit.new_string !== "string") {
      return `${label}old_string must be a non-empty string and ${label}new_string must be a string.`;
    }
    if (edit.replace_all !== undefined && typeof edit.replace_all !== "boolean") return `${label}replace_all must be true or false.`;
    specs.push({ old_string: edit.old_string, new_string: edit.new_string, replace_all: edit.replace_all === true });
  }
  return specs;
}

/** Plan the replacements on LF-normalized text. `name` is the file as shown to the model. */
export function planEdits(content: string, input: Record<string, unknown>, name: string): EditPlan {
  const specs = editSpecs(input);
  if (typeof specs === "string") return { ok: false, error: specs };
  const many = input.edits !== undefined;
  const ranges: Array<{ start: number; end: number; text: string; edit: number }> = [];
  for (const [index, spec] of specs.entries()) {
    const label = many ? `edits[${index}].old_string` : "old_string";
    const oldText = normalize(spec.old_string), newText = normalize(spec.new_string);
    if (oldText === newText) return { ok: false, error: `${label} and its new_string are identical; nothing would change.` };
    const found: number[] = [];
    for (let at = content.indexOf(oldText); at !== -1; at = content.indexOf(oldText, at + oldText.length)) found.push(at);
    if (!found.length) {
      return { ok: false, error: `${label} not found in ${name}. It must match the file exactly, including whitespace, indentation and line breaks (LF and CRLF count as the same). Read the file again with read_file and copy the text exactly.${many ? " No edits were applied." : ""}` };
    }
    if (found.length > 1 && !spec.replace_all) {
      return { ok: false, error: `${label} appears ${found.length} times in ${name}; add surrounding context to make it unique, or set replace_all.${many ? " No edits were applied." : ""}` };
    }
    for (const start of found) ranges.push({ start, end: start + oldText.length, text: newText, edit: index });
  }
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i].start < ranges[i - 1].end) {
      const [a, b] = [ranges[i - 1].edit, ranges[i].edit].sort((x, y) => x - y);
      return { ok: false, error: `edits[${a}] and edits[${b}] overlap in ${name}; every edit is matched against the original file, so their matches must not overlap. Merge them into one edit. No edits were applied.` };
    }
  }
  let out = "", cursor = 0;
  for (const range of ranges) { out += content.slice(cursor, range.start) + range.text; cursor = range.end; }
  return { ok: true, content: out + content.slice(cursor), replacements: ranges.length, edits: specs.length,
    ranges: ranges.map(({ start, end, text }) => ({ start, end, text })) };
}

/** Plain text for a terminal approval prompt: one block per replacement, numbered when there are several. */
export function describeEditRequest(input: Record<string, unknown>, shownEdits = 10): string {
  const pair = (edit: Record<string, unknown>) => `- ${String(edit.old_string).slice(0, 400)}\n+ ${String(edit.new_string).slice(0, 400)}${edit.replace_all === true ? "\n（全部替换）" : ""}`;
  const edits: unknown = input.edits;
  if (!Array.isArray(edits)) return `${input.path}\n${pair(input)}`;
  const shown = edits.slice(0, shownEdits).map((edit, index) => `[${index + 1}/${edits.length}]\n${pair((edit ?? {}) as Record<string, unknown>)}`);
  const more = edits.length > shown.length ? `\n…另有 ${edits.length - shown.length} 处修改未显示` : "";
  return `${input.path}（${edits.length} 处修改，全部匹配才写入）\n${shown.join("\n")}${more}`;
}
