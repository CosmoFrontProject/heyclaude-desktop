// Monitor commands whose stages hold output in a buffer while writing to a pipe (2026-12-06).
// A monitor reads the command's stdout through a pipe, not a terminal, so `cut`, `sed`, `awk`, `grep` without
// --line-buffered, `python` and the like write in blocks of several KiB. Lines then arrive hours late in one batch, or
// never: when the monitor reaches its time limit or is stopped, what such a stage still holds is lost. A real session
// lost a job's final metrics and RL_DONE this way (`ssh … 'tail -F … | grep --line-buffered …' | cut -c1-500`).
// The check is a heuristic over the command text; it only warns and never blocks the monitor.

import { MONITOR_MAX_LINE } from "../limits.js";

export interface BufferedStage { command: string; fix: string }

type Word = { text: string; quoted: string[] };
type Stage = Word[];

/** Split a shell command into pipelines of stages of words. Quotes are kept apart so a quoted remote command can be checked too. */
function parse(command: string): Stage[][] {
  const pipelines: Stage[][] = [];
  let pipeline: Stage[] = [], stage: Stage = [], word: Word | undefined, quote: "'" | '"' | undefined, quoted = "";
  const endWord = () => { if (word) stage.push(word); word = undefined; };
  const endStage = () => { endWord(); if (stage.length) pipeline.push(stage); stage = []; };
  const endPipeline = () => { endStage(); if (pipeline.length) pipelines.push(pipeline); pipeline = []; };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) { word!.quoted.push(quoted); quote = undefined; continue; }
      if (c === "\\" && quote === '"' && i + 1 < command.length) { const n = command[++i]; word!.text += n; quoted += n; continue; }
      word!.text += c; quoted += c; continue;
    }
    if (c === "'" || c === '"') { word ??= { text: "", quoted: [] }; quote = c; quoted = ""; continue; }
    if (c === "\\" && i + 1 < command.length) { word ??= { text: "", quoted: [] }; word.text += command[++i]; continue; }
    if (c === "|") {
      if (command[i + 1] === "|") { i++; endPipeline(); continue; }
      if (command[i + 1] === "&") i++;
      endStage(); continue;
    }
    if (c === "&" && command[i + 1] === "&") { i++; endPipeline(); continue; }
    if (c === ";" || c === "&" || c === "\n" || c === "(" || c === ")" || c === "`") { endPipeline(); continue; }
    if (/\s/.test(c)) { endWord(); continue; }
    word ??= { text: "", quoted: [] };
    word.text += c;
  }
  if (quote && word) word.quoted.push(quoted);
  endPipeline();
  return pipelines;
}

const KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "}", "time", "exec", "nohup", "command", "builtin", "env", "done", "fi", "sudo", "nice", "caffeinate"]);
/** Prefixes that already make the stage write line by line. */
const UNBUFFERED = new Set(["stdbuf", "unbuffer"]);
const REDIRECT = /^\d*(>>?|<<?|>&|<&|&>)/;
const SHELLS = new Set(["ssh", "sh", "bash", "zsh", "dash", "ksh"]);

function fixFor(name: string, index: number, words: string[], text: string): string | undefined {
  const has = (...flags: string[]) => words.some(w => flags.includes(w));
  const piped = index > 0;
  if (/^python(\d+(\.\d+)?)?$/.test(name)) {
    if (words.some(w => /^-[A-Za-z]*u[A-Za-z]*$/.test(w)) || /PYTHONUNBUFFERED=\S/.test(text) || /flush/.test(text)) return undefined;
    return "run python -u (or PYTHONUNBUFFERED=1, or print(..., flush=True))";
  }
  if (!piped) return undefined;
  switch (name) {
    case "grep": case "egrep": case "fgrep": case "ggrep": case "rg":
      return has("--line-buffered") ? undefined : `add --line-buffered to ${name}`;
    case "sed": case "gsed":
      return has("-u", "--unbuffered", "-l") || words.some(w => /^-[A-Za-z]*[ul][A-Za-z]*$/.test(w)) ? undefined : "use sed -l on macOS or sed -u with GNU sed";
    case "awk": case "gawk": case "mawk": case "nawk":
      return /fflush/.test(text) || has("interactive") ? undefined : `call fflush() after each print in ${name}`;
    case "jq":
      return has("--unbuffered") ? undefined : "add --unbuffered to jq";
    case "cut":
      return `remove it: monitor lines are already cut at ${MONITOR_MAX_LINE} characters (or use awk '{print substr($0,1,500); fflush()}')`;
    case "sort": case "wc": case "tac":
      return "remove it: it only prints when its input ends";
    case "tr": case "uniq": case "column": case "paste": case "fold": case "nl": case "rev": case "perl": case "ruby":
      return `remove ${name} or replace it with awk ... fflush()`;
  }
  return undefined;
}

function check(command: string, found: BufferedStage[], depth: number) {
  for (const pipeline of parse(command)) {
    pipeline.forEach((stage, index) => {
      let start = 0;
      while (start < stage.length && (KEYWORDS.has(stage[start].text) || /^[A-Za-z_]\w*=/.test(stage[start].text) || REDIRECT.test(stage[start].text))) start++;
      if (start >= stage.length) return;
      const name = stage[start].text.split("/").pop()!;
      if (UNBUFFERED.has(name)) return;
      const args = stage.slice(start + 1).filter(w => !REDIRECT.test(w.text));
      const text = stage.map(w => w.text).join(" ");
      const fix = fixFor(name, index, args.map(w => w.text), text);
      if (fix && !found.some(f => f.command === name && f.fix === fix)) found.push({ command: name, fix });
      // A remote or nested command (`ssh host 'a | b'`, `bash -c 'a | b'`) has its own pipeline.
      if (depth < 3 && SHELLS.has(name)) {
        for (const w of args) for (const q of w.quoted) if (/[|]/.test(q) || /\bpython/.test(q)) check(q, found, depth + 1);
      }
    });
  }
}

/** Stages of a monitor command that would hold their output in a buffer, with how to fix each. */
export function bufferedStages(command: string): BufferedStage[] {
  const found: BufferedStage[] = [];
  try { check(command, found, 0); } catch { /* a heuristic must never break starting a monitor */ }
  return found;
}

/** A warning for the monitor's start result, or "" when no stage looks buffered. */
export function monitorBufferingWarning(command: string, id: string): string {
  const stages = bufferedStages(command);
  if (!stages.length) return "";
  const names = [...new Set(stages.map(s => s.command))].map(n => `\`${n}\``).join(", ");
  return `\nWarning: ${names} in this command ${stages.length > 1 ? "hold" : "holds"} output in a buffer while writing to a pipe, so lines may arrive late in large batches or be lost when the monitor stops. Fix: ${stages.map(s => s.fix).join("; ")}. Unless the output does not matter, task_stop {"id":"${id}"} and start a corrected monitor.`;
}

function duration(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** How long a monitor had been quiet before it ends; after this, its end says to check what happened meanwhile. */
export const MONITOR_QUIET_NOTE_MS = 15 * 60_000;

/** Extra sentences for a monitor's end event: when it last printed and, after a long quiet stretch, what may have been missed. */
export function monitorEndNote(e: { reason: "exit" | "timeout" | "stopped" | "flood"; command?: string; startedAt?: number; lastEventAt?: number; endedAt?: number; events: number }): string {
  if (e.reason === "flood" || e.startedAt === undefined || e.endedAt === undefined) return "";
  const quiet = Math.max(0, e.endedAt - (e.lastEventAt ?? e.startedAt));
  let note = e.events ? ` The last batch arrived ${duration(quiet)} before it ended.` : ` It printed nothing in ${duration(quiet)}.`;
  if (e.reason === "exit" || quiet < MONITOR_QUIET_NOTE_MS) return note;
  const stages = e.command ? [...new Set(bufferedStages(e.command).map(s => s.command))] : [];
  if (stages.length) note += ` Its command had stages that buffer output when writing to a pipe (${stages.join(", ")}): lines they still held were lost when it stopped.`;
  return note + " Before re-arming, check the log or the job's state for anything that happened while it was quiet; a new tail -n0 or tail -F starts from now.";
}
