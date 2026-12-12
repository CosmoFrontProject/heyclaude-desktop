// Local skills: the Claude Code skills in the user's own ~/.claude/skills (one folder each, with a SKILL.md). Claude
// Code runs on the server and only sees the server's skills, so this client lists the user's (name and description
// only), names them in hello, and lets read_file, grep and glob read that one folder. Nothing here writes, and nothing
// else under ~/.claude is opened: credentials and settings live there.
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanLocalSkills, cleanSkillLine, MAX_LOCAL_SKILL_DESCRIPTION, sortLocalSkills, type LocalSkill } from "../../../src/local-skills";
import { credentialPathReason } from "../../../src/client/credential-paths";
import { isPathWithin } from "../../../src/client/workspace-safety";

/** A larger SKILL.md is not listed. */
export const MAX_SKILL_FILE_BYTES = 256 * 1024;
/** Only the beginning of SKILL.md is read: the frontmatter is at its top. */
const FRONTMATTER_BYTES = 64 * 1024;
const FRONTMATTER_LINES = 200;
const VALUE_LINES = 40;
/** Entries of the skills folder looked at, in name order. */
const MAX_FOLDERS = 500;
/** How long a listing is reused; a starting session always reads again. */
export const LOCAL_SKILLS_CACHE_MS = 5000;

export const skillsDirectory = (home = os.homedir()) => path.join(home, ".claude", "skills");

const within = (file: string, directory: string) => {
  const relative = path.relative(directory, file);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
};

/**
 * The real path of ~/.claude/skills when it may be read, else undefined. The folder may be the user's link to another
 * place (a dotfiles checkout); a link that would open the home folder, the rest of ~/.claude, a whole disk or a
 * credential folder is not followed.
 */
export function readableSkillsRoot(home = os.homedir()): string | undefined {
  let real: string;
  try {
    real = realpathSync.native(skillsDirectory(home));
    if (!statSync(real).isDirectory()) return undefined;
  } catch { return undefined; }
  if (real === path.parse(real).root || isPathWithin(path.join(home, ".claude"), real) || credentialPathReason(real, home)) return undefined;
  return real;
}

/**
 * `name` and `description` from a SKILL.md's YAML frontmatter, as raw text. Not a YAML parser: only those two keys at
 * the top level, written on one line (plain or quoted) or as indented lines that follow (`>`/`|` blocks and plain
 * continuations, joined with spaces). Everything else is ignored, and nothing is read past a bounded number of lines.
 */
export function parseSkillFrontmatter(text: string): { name?: string; description?: string } {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/, FRONTMATTER_LINES + 1);
  if (lines[0]?.trimEnd() !== "---") return {};
  const found: { name?: string; description?: string } = {};
  const indented = (line: string | undefined) => line !== undefined && /^[ \t]+\S/.test(line);
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)\s*$/.test(lines[i])) return found;
    // `[^]`: a value may hold characters a regular expression's `.` stops at (U+2028); they are cleaned later.
    const match = /^(name|description)[ \t]*:(?:[ \t]+([^]*))?$/.exec(lines[i]);
    if (!match) continue;
    const key = match[1] as "name" | "description";
    const first = (match[2] ?? "").trim();
    // Indented lines belong to this key, whatever style it is written in.
    const more: string[] = [];
    while (indented(lines[i + 1]) || (lines[i + 1]?.trim() === "" && indented(lines[i + 2]))) {
      i++;
      if (more.length < VALUE_LINES && lines[i].trim()) more.push(lines[i].trim());
    }
    if (found[key] !== undefined) continue;
    const block = /^[|>][+-]?\d?(?:\s+#.*)?$/.test(first);
    found[key] = scalar(block ? more.join(" ") : [first, ...more].join(" ").trim(), block);
  }
  return {}; // never closed: not frontmatter
}

function scalar(value: string, literal: boolean): string {
  if (literal) return value;
  if (value.startsWith('"')) {
    const end = /^"((?:[^"\\]|\\.)*)"/.exec(value);
    return (end ? end[1] : value.slice(1)).replace(/\\(["\\/])/g, "$1").replace(/\\[nrt]/g, " ");
  }
  if (value.startsWith("'")) {
    const end = /^'((?:[^']|'')*)'/.exec(value);
    return (end ? end[1] : value.slice(1)).replace(/''/g, "'");
  }
  return value.replace(/\s+#.*$/, "");
}

const NAME_CHARS = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
/** A usable skill name from the frontmatter's, else from the folder's; at most 64 characters. */
function skillName(declared: string | undefined, folder: string): string | undefined {
  for (const candidate of [cleanSkillLine(declared, 200), folder]) {
    if (NAME_CHARS.test(candidate)) return candidate.slice(0, 64);
  }
  return undefined;
}

function readHead(file: string): string | undefined {
  // The last component cannot be swapped for a link between the realpath check and this open.
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_SKILL_FILE_BYTES) return undefined;
    const buffer = Buffer.alloc(Math.min(stats.size, FRONTMATTER_BYTES));
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString("utf8");
  } finally { closeSync(fd); }
}

/**
 * The catalogue of `<home>/.claude/skills/<folder>/SKILL.md` (one level), sorted by name and within the wire limits
 * (cleanLocalSkills). A skill folder that is a link is listed only when its real path stays inside the real skills
 * folder; the same holds for SKILL.md itself. Unreadable or oversized entries are left out silently.
 */
export function discoverLocalSkills(home = os.homedir()): LocalSkill[] {
  const root = readableSkillsRoot(home);
  if (!root) return [];
  let folders: string[];
  try {
    folders = readdirSync(root, { withFileTypes: true }).filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith("."))
      .map((entry) => entry.name).sort().slice(0, MAX_FOLDERS);
  } catch { return []; }
  const found: LocalSkill[] = [];
  for (const folder of folders) {
    try {
      const directory: string = realpathSync.native(path.join(root, folder));
      if (directory === root || !within(directory, root)) continue;
      const file: string = realpathSync.native(path.join(directory, "SKILL.md"));
      if (!within(file, root)) continue;
      const head = readHead(file);
      if (head === undefined) continue;
      const meta = parseSkillFrontmatter(head);
      const name = skillName(meta.name, folder);
      if (!name) continue;
      found.push({ name, description: cleanSkillLine(meta.description, MAX_LOCAL_SKILL_DESCRIPTION), path: directory });
    } catch { /* no SKILL.md, not readable, or a link that leads nowhere */ }
  }
  return cleanLocalSkills(sortLocalSkills(found));
}

/** What a session needs: the catalogue for hello, and where its read tools may read besides the workspace. */
export interface LocalSkillsSource {
  /** The setting "把本机技能告诉 Claude". Off: nothing is listed and nothing outside the workspace is readable. */
  readonly enabled: boolean;
  list(fresh?: boolean): LocalSkill[];
  readRoots(): string[];
}

export class LocalSkillsCatalog implements LocalSkillsSource {
  private cached?: { at: number; skills: LocalSkill[] };
  constructor(private readonly options: { enabled: () => boolean; home?: string; now?: () => number }) {}

  get enabled() { return this.options.enabled(); }

  /** The catalogue ([] while the setting is off). `fresh` reads the folder again: a session is starting. */
  list(fresh = false): LocalSkill[] {
    if (!this.enabled) { this.cached = undefined; return []; }
    const now = (this.options.now ?? Date.now)();
    if (!fresh && this.cached && now - this.cached.at < LOCAL_SKILLS_CACHE_MS && now >= this.cached.at) return this.cached.skills;
    this.cached = { at: now, skills: discoverLocalSkills(this.options.home) };
    return this.cached.skills;
  }

  /** The real skills folder, for the executor's read-only exception; nothing while the setting is off. */
  readRoots(): string[] {
    if (!this.enabled) return [];
    const root = readableSkillsRoot(this.options.home);
    return root ? [root] : [];
  }
}
