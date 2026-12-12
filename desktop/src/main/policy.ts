// Local, deterministic rules for bash commands and credential file paths.
//   "allow"   - clearly read-only or routine project work; runs without asking in auto mode
//   "ask"     - always needs the user, in every mode (credentials, sudo, download-and-run, uploads, ...)
//   "unknown" - the rules can't tell; auto mode asks the user
import { readdirSync, statSync, type Dirent } from "node:fs";
import path from "node:path";
import { CREDENTIAL_COMMAND_RULES, credentialPathReason } from "../../../src/client/credential-paths.js";

export type RuleVerdict = { verdict: "allow" | "ask" | "unknown"; reason: string };

// Issue #72 C: a command name may be spelled with a directory (`/usr/bin/sudo`, `./../../bin/ssh`); the rules match the
// name after any leading path, at the start of a segment or after whitespace or `(`.
const AT = String.raw`(?:^|[\s;&|(])(?:[^\s;&|()'"=:]*\/)?`;
const named = (names: string, tail = String.raw`\s`) => new RegExp(`${AT}(?:${names})${tail}`);
// `git` followed by global options (`git -C dir`, `git -c key=value`, `git --git-dir=x`) before the subcommand.
const GIT = String.raw`\bgit(?:\s+(?:-[Cc]\s+\S+|--(?:git-dir|work-tree|namespace)\s+\S+|-[a-zA-Z]+|--[\w-]+(?:=\S+)?))*\s+`;
const git = (rest: string) => new RegExp(GIT + rest);

const HARD_ASK: ReadonlyArray<readonly [RegExp, string]> = [
  [named("sudo|doas|su"), "需要管理员权限"],
  ...CREDENTIAL_COMMAND_RULES,
  [/\b(curl|wget)\b[^|;&]*\|\s*(?:sudo\s+)?(?:[^\s;&|()'"=:]*\/)?(?:env\s+)?(sh|bash|zsh|fish|dash|ksh|python3?|node|perl|ruby)\b/, "从网上下载后直接执行"],
  [/\b(sh|bash|zsh)\s+(-c\s+)?["']?\s*<\(\s*(curl|wget)\b/, "从网上下载后直接执行"],
  [/\beval\s+["']?\$\(\s*(curl|wget)\b/, "从网上下载后直接执行"],
  // Short options combine (`-sT f`, `-sd@body`); -d/-F/-T send data whatever follows them.
  [/\bcurl\b.*\s(-[a-zA-Z]*[dFT]|--data[\w-]*|--form[\w-]*|--upload-file|--json)(\s|=|$|\S)/, "向外部发送数据"],
  [/\bcurl\b.*\s(-X|--request)(\s*|=)["']?(POST|PUT|PATCH|DELETE)\b/i, "向外部发送数据"],
  [/\bwget\b.*--(post|body)-(data|file)/, "向外部发送数据"],
  [named("nc|ncat|netcat|socat|telnet"), "建立网络连接"],
  [named("ssh|scp|sftp"), "连接远程主机"],
  [new RegExp(String.raw`${AT}rsync\s[^;&|]*\S+:`), "同步到远程主机"],
  // -f / -d in any short-option group (`-uf`), the long forms, and refspecs that force (`+main`) or delete (`:main`).
  [git(String.raw`push\b[^;&|]*\s(-[a-zA-Z]*[fd][a-zA-Z]*|--force(-with-lease)?(=\S*)?|--force-if-includes|--mirror|--delete|--prune)(?=$|[\s;&|])`), "强制推送或删除远程分支"],
  [git(String.raw`push\b[^;&|]*\s[+:]\S`), "强制推送或删除远程分支"],
  [git(String.raw`(reset\s+([^;&|]*\s)?--hard|clean\s+([^;&|]*\s)?(-[a-zA-Z]*f|--force)|checkout\s+([^;&|]*\s)?(-f|--force)(?=$|[\s;&|])|checkout\s+([^;&|]*\s)?(--\s+)?\.(?=$|[\s;&|])|restore\s+(-\S+\s+)*(--\s+)?\.(?=$|[\s;&|])|stash\s+(drop|clear))`), "丢弃未提交的改动"],
  [git(String.raw`branch\s+([^;&|]*\s)?-D\b`), "强制删除分支"],
  [/\b(chmod|chown|chgrp)\s+(-[a-zA-Z]*R|--recursive)\b/, "递归修改权限"],
  [named("mkfs\\S*|diskutil|fdisk|launchctl|crontab|osascript|shutdown|reboot|halt|killall|pkill|csrutil|nvram|systemsetup|scutil", String.raw`\b`), "修改系统或其他进程"],
  // dd reads and writes devices and files byte for byte.
  [new RegExp(String.raw`${AT}dd\s[^;&|]*\b(if|of)=`), "修改系统或其他进程"],
  [/\bdefaults\s+(write|delete)\b/, "修改系统设置"],
  [/\bkill\s+-(9|KILL)\b/, "强制结束进程"],
  [new RegExp(String.raw`${AT}(npm|pnpm|yarn)\s+(i|install|add|remove|rm|uninstall|un)\b[^;&|]*\s(-g|--global)\b`), "全局安装软件"],
  [new RegExp(String.raw`${AT}(npm|pnpm)\s+(-g|--global)\s+(i|install|add|remove|rm|uninstall|un)\b`), "全局安装软件"],
  [new RegExp(String.raw`${AT}yarn\s+global\s+(add|remove)\b`), "全局安装软件"],
  [new RegExp(String.raw`${AT}brew\s+(install|uninstall|reinstall|upgrade|tap)\b`), "安装系统软件"],
  [new RegExp(String.raw`${AT}pip3?\s+install\b(?![^;&|]*(-r\s|--user|-e\s))[^;&|]*--break-system-packages`), "安装系统级 Python 包"],
  [/:\(\)\s*\{\s*:\|:&\s*\};:/, "fork 炸弹"],
];

// Windows tools, matched against the command with backslashes turned into slashes and `.exe` dropped, so a full
// path (C:/Windows/System32/certutil) counts too. The Windows counterparts of the macOS rules above: interpreters
// and script hosts the rules cannot read, download-and-run and proxy-execution tools, changes to accounts,
// permissions, services, boot and disks, other processes, persistent settings, and system-wide installers.
const win = (names: string, tail = "") => new RegExp(String.raw`(?:^|[\s;&|(/"'])(?:${names})(?=$|[\s"';&|)])${tail}`, "i");
const WINDOWS_HARD_ASK: ReadonlyArray<readonly [RegExp, string]> = [
  [win("powershell|pwsh|cmd|wscript|cscript|mshta|runas|schtasks|reg"), "运行 Windows 命令解释器或系统管理工具"],
  [win("certutil", String.raw`[^;&|]*\s[-/](?:urlcache|verifyctl|url|decode|decodehex)\b`), "从网上下载或解码文件"],
  [win("bitsadmin"), "从网上下载或解码文件"],
  [win("rundll32|regsvr32|regasm|regsvcs|installutil|msiexec|wmic|forfiles|pcalua|cmstp|odbcconf"), "通过系统工具间接执行程序"],
  [win("net|net1", String.raw`\s+(?:user|localgroup|group|share|use|accounts)\b`), "修改系统或其他进程"],
  [win("icacls|takeown|cacls|bcdedit|diskpart|vssadmin|wevtutil|netsh|taskkill|tskill|setx"), "修改系统或其他进程"],
  [win("format", String.raw`\s+[A-Za-z]:`), "修改系统或其他进程"],
  [win("sc", String.raw`\s+(?:create|config|delete|stop|start|failure|sdset|privs)\b`), "修改系统或其他进程"],
  [win("winget|choco|scoop", String.raw`\s+(?:install|uninstall|upgrade|update|add|remove)\b`), "安装系统软件"],
];

// Commands that only read. Arguments must stay inside the workspace (checked separately).
const READ_ONLY_CMDS = new Set([
  "ls", "pwd", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "ag", "echo", "printf", "which", "type",
  "file", "stat", "du", "df", "tree", "sort", "uniq", "cut", "tr", "diff", "cmp", "basename", "dirname", "realpath",
  "readlink", "date", "whoami", "uname", "true", "false", "test", "[", "jq", "md5", "md5sum", "shasum", "sha1sum",
  "sha256sum", "nl", "column", "less", "more", "hostname", "id", "cal", "seq", "expr", "comm", "paste", "fold", "rev",
  "xxd", "hexdump", "od", "strings", "otool", "lsof", "ps", "uptime", "sw_vers", "arch", "nproc", "sysctl",
]);
const GIT_READ = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "blame", "describe", "shortlog", "grep",
  "cat-file", "reflog", "whatchanged", "show-ref", "for-each-ref", "merge-base", "name-rev", "count-objects", "version", "help",
]);
const VERSION_FLAGS = new Set(["--version", "-v", "-V", "version", "--help", "-h"]);

/** Split a command line into simple segments at && || ; | & and newlines, outside quotes. */
function segments(cmd: string): string[] {
  const out: string[] = [];
  let cur = "", quote = "";
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) { cur += c; if (c === quote) quote = ""; else if (c === "\\" && quote === '"') cur += cmd[++i] ?? ""; continue; }
    if (c === "'" || c === '"') { quote = c; cur += c; continue; }
    if (c === "\\") { cur += c + (cmd[++i] ?? ""); continue; }
    if (c === ";" || c === "\n" || c === "|" || (c === "&" && cmd[i - 1] !== ">" && cmd[i + 1] !== ">")) {
      out.push(cur); cur = "";
      if ((c === "|" || c === "&") && cmd[i + 1] === c) i++;
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function tokenize(seg: string): string[] {
  return (seg.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((t) => t.replace(/^(["'])(.*)\1$/, "$2"));
}

/** True if a path-looking argument would point outside the workspace. */
function escapes(arg: string, root: string, home: string): boolean {
  if (arg.startsWith("-")) {
    const eq = arg.indexOf("=");
    return eq > 0 ? escapes(arg.slice(eq + 1), root, home) : false;
  }
  if (/^\w+:\/\//.test(arg)) return false; // URLs are not paths
  if (arg.startsWith("~") || arg.includes("$")) return true;
  if (process.platform === "win32") {
    if (/^[\\/]/.test(arg) || /^[A-Za-z]:[^\\/]/.test(arg)) return true;
    arg = arg.replaceAll("\\", "/");
  }
  if (!arg.includes("/") && arg !== "..") return false;
  const abs = path.resolve(root, arg.replace(/^~(?=\/|$)/, home));
  return abs !== root && !abs.startsWith(root + path.sep);
}

/**
 * Issue #72 C: options of the read-only commands that run another program (`sort --compress-program`, `rg --pre`) or
 * change the system (`sysctl -w`, `date -s`, `hostname <name>`).
 */
function runsOrChanges(base: string, args: string[]): boolean {
  switch (base) {
    case "sort": return args.some((a) => /^--compress-prog(ram)?(=|$)/.test(a));
    case "rg": return args.some((a) => /^--pre(-glob)?(=|$)/.test(a));
    case "sysctl": return args.some((a) => a === "-w" || /^-[a-zA-Z]*w/.test(a) || a.includes("="));
    case "date": return args.some((a) => a === "-s" || /^--set(=|$)/.test(a) || /^\d{4,}/.test(a));
    case "hostname": return args.some((a) => !a.startsWith("-")) || args.some((a) => /^-[a-zA-Z]*[bF]/.test(a));
    default: return false;
  }
}

/** Programs that print file contents (not just names or sizes). */
const CONTENT_READERS = new Set([
  "cat", "head", "tail", "grep", "egrep", "fgrep", "rg", "ag", "less", "more", "nl", "sort", "uniq", "cut", "tr", "diff",
  "cmp", "strings", "xxd", "hexdump", "od", "column", "comm", "paste", "fold", "rev", "jq", "sed",
]);
/** Readers whose first operand is a pattern, filter or script rather than a file, unless an option gave it. */
const PATTERN_FIRST = new Set(["grep", "egrep", "fgrep", "rg", "ag", "jq", "sed"]);
// Names a wildcard is checked against when its folder cannot be listed.
const CREDENTIAL_SAMPLES = [".env", ".env.local", ".env.production", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".pgpass"];
const WALK_LIMIT = 20_000;
const SKIPPED_DIRS = new Set(["node_modules", ".git"]);

/** A shell wildcard as a RegExp: `*` and `?` do not match a leading dot, as in bash without dotglob. */
function globRegExp(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    const lead = i === 0 ? "(?!\\.)" : "";
    if (c === "*") out += `${lead}.*`;
    else if (c === "?") out += `${lead}.`;
    else if (c === "[") {
      const close = pattern.indexOf("]", i + 2);
      if (close < 0) { out += "\\["; continue; }
      out += `[${pattern.slice(i + 1, close).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
      i = close;
    } else out += c.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

/** True when the folder, searched like `grep -r` (dot entries too unless `hidden` is false), holds a credential file. */
function credentialUnder(dir: string, home: string, hidden: boolean): boolean {
  const stack = [dir];
  let seen = 0;
  while (stack.length) {
    const folder = stack.pop()!;
    let entries: Dirent[];
    try { entries = readdirSync(folder, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (++seen > WALK_LIMIT) return true; // too large to check: the rules cannot tell
      if (!hidden && entry.name.startsWith(".")) continue;
      const full = path.join(folder, entry.name);
      if (credentialPathReason(full, home)) return true;
      if (entry.isDirectory() && !SKIPPED_DIRS.has(entry.name)) stack.push(full);
    }
  }
  return false;
}

/**
 * Issue #72 C: a read-only command with a wildcard, a recursive flag or a folder argument reads files the command text
 * does not name (`grep -rn API_KEY .` reads .env). Those targets are looked up against the credential inventory; a
 * hit leaves the decision to the user ("unknown"), it is not a hard rule.
 */
function readsCredentials(base: string, args: string[], root: string, home: string): boolean {
  if (!CONTENT_READERS.has(base)) return false;
  const operands = args.filter((a) => !a.startsWith("-"));
  const patternGiven = args.some((a) => /^-[a-zA-Z]*[ef]$/.test(a) || /^--(regexp|file|expression)(=|$)/.test(a));
  // Approximate: an option's own value (grep -A 3) may be taken for an operand; that only adds a path to look up.
  const files = operands.slice(PATTERN_FIRST.has(base) && !patternGiven ? 1 : 0);
  const resolve = (a: string) => path.resolve(root, a.replace(/^~(?=\/|$)/, home));
  for (const operand of files) {
    if (!/[*?[]/.test(operand)) continue;
    const dir = path.dirname(operand), pattern = globRegExp(path.basename(operand));
    if (/[*?[]/.test(dir)) { if (CREDENTIAL_SAMPLES.some((name) => pattern.test(name))) return true; continue; }
    let names: string[];
    try { names = readdirSync(resolve(dir)); } catch { names = CREDENTIAL_SAMPLES; }
    if (names.some((name) => pattern.test(name) && credentialPathReason(path.join(resolve(dir), name), home))) return true;
  }
  const grepLike = base === "grep" || base === "egrep" || base === "fgrep";
  const recursive = grepLike ? args.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === "--recursive" || a === "--dereference-recursive" || /^--directories=recurse$/.test(a))
    : base === "rg" || base === "ag";
  if (!recursive) return false;
  // rg and ag skip dot files unless told otherwise; grep -r reads everything.
  const hidden = grepLike || args.some((a) => a === "--hidden" || /^-[a-zA-Z]*u/.test(a) || a === "--no-ignore" || a === "-.");
  // No path operand means the current folder.
  const paths = files.filter((a) => !/[*?[]/.test(a));
  for (const target of paths.length ? paths : ["."]) {
    const abs = resolve(target);
    let isDir = false;
    try { isDir = statSync(abs).isDirectory(); } catch { /* missing: the command fails on its own */ }
    if (isDir && credentialUnder(abs, home, hidden)) return true;
  }
  return false;
}

/**
 * Issue #72 C: a sed script that only prints. Parsed command by command, so `w`/`W` (write a file), `e` (run a
 * command), `r`/`R` (read another file) and the `w`/`e` flags of `s` are found wherever they are, not only at the
 * start of the script. A script file (`-f`) cannot be read here.
 */
function sedReadsOnly(args: string[]): boolean {
  if (args.some((a) => /^-[a-zA-Z]*i/.test(a) || /^--in-place(=|$)/.test(a) || /^-[a-zA-Z]*f/.test(a) || /^--file(=|$)/.test(a))) return false;
  const scripts: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-e" || a === "--expression") { if (args[i + 1] === undefined) return false; scripts.push(args[++i]); }
    else if (a.startsWith("--expression=")) scripts.push(a.slice("--expression=".length));
    else if (/^-[a-zA-Z]*e$/.test(a)) { if (args[i + 1] === undefined) return false; scripts.push(args[++i]); }
  }
  if (!scripts.length) {
    const first = args.find((a) => !a.startsWith("-"));
    if (first === undefined) return true;
    scripts.push(first);
  }
  return scripts.every(sedScriptReadsOnly);
}

function sedScriptReadsOnly(script: string): boolean {
  let i = 0;
  const n = script.length;
  const skipDelimited = (delim: string) => { // from just after an opening delimiter to just after the closing one
    while (i < n && script[i] !== delim) { if (script[i] === "\\") i++; i++; }
    if (i >= n) return false;
    i++;
    return true;
  };
  const skipAddress = () => {
    if (script[i] === "/") { i++; if (!skipDelimited("/")) return false; }
    else if (script[i] === "\\" && i + 1 < n) { const d = script[i + 1]; i += 2; if (!skipDelimited(d)) return false; }
    else while (i < n && /[\d$~+]/.test(script[i])) i++;
    while (i < n && /[IM]/.test(script[i])) i++;
    return true;
  };
  while (i < n) {
    while (i < n && /[\s;{}]/.test(script[i])) i++;
    if (i >= n) break;
    if (!skipAddress()) return false;
    if (script[i] === ",") { i++; if (!skipAddress()) return false; }
    while (i < n && /[\s!]/.test(script[i])) i++;
    const c = script[i++];
    if (c === undefined) return false;
    if (c === "{" || c === "}") continue;
    if (c === "#") { while (i < n && script[i] !== "\n") i++; continue; }
    if (c === "s" || c === "y") {
      const delim = script[i++];
      if (!delim || delim === "\\" || delim === "\n") return false;
      if (!skipDelimited(delim) || !skipDelimited(delim)) return false;
      if (c === "s") {
        const flags = /^[^;\n}]*/.exec(script.slice(i))![0];
        if (/[wWe]/.test(flags)) return false;
        i += flags.length;
      }
      continue;
    }
    if ("aic".includes(c)) { while (i < n && script[i] !== "\n") { if (script[i] === "\\") i++; i++; } continue; }
    if (":btT".includes(c)) { while (i < n && script[i] !== ";" && script[i] !== "\n") i++; continue; }
    if ("pdDnNPhHgGxlzF=qQ".includes(c)) { while (i < n && /[\d ]/.test(script[i]) && script[i] !== "\n") i++; continue; }
    return false; // w W e r R v and anything this parser does not know
  }
  return true;
}

function safeSegment(seg: string, root: string, home: string): boolean {
  // Output redirections were already checked in judgeBash; drop them so their targets aren't read as arguments.
  const toks = tokenize(seg.replace(/(?:\d|&)?>{1,2}\s*(&\d|[^\s;&|]+)/g, " "));
  if (!toks.length) return true;
  if (/^\w+=/.test(toks[0])) return false; // env-var prefixes can change what runs
  const [cmd, ...args] = toks;
  const base = path.basename(cmd);
  if (cmd.includes("/") && !(cmd.startsWith("./") || cmd.startsWith("node_modules/.bin/"))) return false;
  // Issue #72 C: a project script is one inside the workspace. `./../../usr/bin/ssh` starts with ./ but is not.
  if (cmd.includes("/") && (cmd.split("/").includes("..") || escapes(cmd, root, home))) return false;
  const argsInside = args.every((a) => !escapes(a, root, home));

  if (args.length === 1 && VERSION_FLAGS.has(args[0])) return true;
  if (base === "cd") return argsInside;
  // A pattern or sed script is not a path (`sed -n '/a/,/b/p'`, `grep 'x/y'`); patterns given with -e still are checked.
  const pathArgs = PATTERN_FIRST.has(base) && !args.some((a) => /^-[a-zA-Z]*[ef]$/.test(a) || /^--(regexp|file|expression)(=|$)/.test(a))
    ? args.filter((a, i) => i !== args.findIndex((b) => !b.startsWith("-"))) : args;
  const pathsInside = pathArgs.every((a) => !escapes(a, root, home));
  if (READ_ONLY_CMDS.has(base)) return pathsInside && !runsOrChanges(base, args) && !readsCredentials(base, args, root, home);
  if (base === "find") return argsInside && !args.some((a) => /^-(exec|execdir|ok|okdir|delete|fprint\w*|fls)$/.test(a));
  if (base === "sed") return pathsInside && sedReadsOnly(args) && !readsCredentials(base, args, root, home);
  if (base === "git") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (!sub) return true;
    // Issue #72 C: `git grep -O<cmd>` / `--open-files-in-pager=<cmd>` runs a program on the matching files.
    if (sub === "grep" && args.some((a) => /^(-O|--open-files-in-pager)/.test(a))) return false;
    if (GIT_READ.has(sub)) return argsInside;
    if (sub === "branch") return !args.some((a) => /^-(d|D|m|M|c|C)$|^--(delete|move|copy|force)$/.test(a));
    if (sub === "remote") return args.length <= 2 && args.every((a) => a === "remote" || a === "-v");
    if (sub === "stash") return args.includes("list") || args.includes("show");
    if (sub === "config") return args.includes("--get") || args.includes("--list") || args.includes("-l");
    return false;
  }
  if (base === "mkdir" || base === "touch") return argsInside && args.length > 0;

  // Routine project work: tests, builds, linters, running project scripts.
  if (["npm", "pnpm", "yarn", "bun"].includes(base)) {
    const sub = args[0];
    if (["test", "t", "run", "run-script", "ls", "list", "outdated", "why", "view", "info", "audit"].includes(sub)) return argsInside;
    if (base === "yarn" && sub && !["add", "remove", "install", "global", "dlx", "exec", "publish", "unlink", "link"].includes(sub)) return argsInside;
    return false;
  }
  if (base === "npx" || base === "pnpx") {
    const tool = args.find((a) => !a.startsWith("-"));
    return !!tool && ["tsc", "vitest", "jest", "eslint", "prettier", "tsx", "mocha", "playwright", "biome", "ts-node"].includes(tool) && argsInside;
  }
  if (["tsc", "vitest", "jest", "eslint", "prettier", "pytest", "ruff", "mypy", "black", "flake8", "pyright", "make", "cmake", "ctest", "swift", "xcodebuild"].includes(base)) return argsInside;
  if (["node", "python", "python3", "deno", "ruby", "tsx", "bun"].includes(base)) {
    if (args.some((a) => ["-c", "-e", "--eval", "-p", "--print"].includes(a))) return false; // inline code: ask the user
    return argsInside && args.length > 0;
  }
  if (base === "cargo") return ["build", "test", "check", "run", "clippy", "fmt", "doc", "bench", "tree", "metadata"].includes(args[0]) && argsInside;
  if (base === "go") return ["build", "test", "vet", "run", "fmt", "list", "env", "doc", "mod"].includes(args[0]) && args[1] !== "edit" && argsInside;
  if (cmd.startsWith("./") || cmd.startsWith("node_modules/.bin/")) return argsInside;
  return false;
}

/**
 * Issue #72 C: the command a wrapper runs (`command rm`, `nohup x`, `env A=1 x`, `time x`, `nice -n 5 x`), so the
 * rm and sh checks see it.
 */
function unwrap(toks: string[]): string[] {
  let rest = toks;
  for (let guard = 0; guard < 8 && rest.length; guard++) {
    const name = path.basename(rest[0]);
    if (["command", "builtin", "exec", "nohup", "time", "caffeinate"].includes(name)) rest = rest.slice(1).filter((t, i) => i > 0 || !/^-[a-zA-Z]+$/.test(t));
    else if (name === "nice") rest = rest.slice(rest[1] === "-n" ? 3 : /^-\S+$/.test(rest[1] ?? "") ? 2 : 1);
    else if (name === "env") { rest = rest.slice(1); while (rest.length && (/^\w+=/.test(rest[0]) || /^-/.test(rest[0]))) rest = rest.slice(1); }
    else if (/^\w+=/.test(rest[0])) rest = rest.slice(1);
    else break;
  }
  return rest;
}

/** Extra check for web_fetch on public URLs: very long URLs can smuggle data out in the path or query. */
export function judgeFetchUrl(url: string): RuleVerdict {
  let u: URL;
  try { u = new URL(url); } catch { return { verdict: "allow", reason: "网址无效，执行器会拒绝" }; }
  const payload = u.pathname.length + u.search.length + u.hash.length;
  if (payload > 300 || /[A-Za-z0-9+/_-]{120,}/.test(u.pathname + u.search)) return { verdict: "ask", reason: "网址很长，可能夹带数据外传" };
  return { verdict: "allow", reason: "抓取公开网页" };
}

/** Paths use the same credential inventory as HARD_ASK; glob names alone do not expose contents. */
export function judgeFilePath(file: string, root: string, home: string): RuleVerdict {
  const reason = credentialPathReason(path.resolve(root, file.replace(/^~(?=\/|$)/, home)), home);
  return reason ? { verdict: "ask", reason } : { verdict: "allow", reason: "普通项目文件" };
}

export function judgeBash(command: string, root: string, home: string): RuleVerdict {
  const cmd = command.trim();
  const windows = process.platform === "win32";
  const native = windows ? cmd.replaceAll("\\", "/").replace(/\.exe\b/gi, "") : cmd;
  if (windows) for (const [re, reason] of WINDOWS_HARD_ASK) if (re.test(native)) return { verdict: "ask", reason };
  for (const [re, reason] of HARD_ASK) if (re.test(cmd) || re.test(native)) return { verdict: "ask", reason };

  for (const seg of segments(cmd)) {
    const toks = unwrap(tokenize(seg));
    const name = path.basename(toks[0] ?? "");
    // Issue #72 C: `sh -c '<script>'` is judged by its script too, so the rules see what it runs.
    if (/^(sh|bash|zsh|dash|ksh)$/.test(name)) {
      const at = toks.findIndex((t, i) => i > 0 && /^-[a-zA-Z]*c$/.test(t));
      if (at > 0 && toks[at + 1] !== undefined) {
        const inner = judgeBash(toks[at + 1], root, home);
        if (inner.verdict === "ask") return inner;
      }
    }
    // rm: anything recursive or forced that reaches outside the workspace or is very broad
    if (name === "rm") {
      const flags = toks.slice(1).filter((t) => t.startsWith("-")).join("");
      const targets = toks.slice(1).filter((t) => !t.startsWith("-"));
      const broad = targets.some((t) => t === "*" || t === "/" || t.replace(/\/\*?$/, "") === "." || escapes(t, root, home)
        || path.resolve(root, t.replace(/\/\*$/, "")) === root || t.includes("*") && t.includes("/"));
      if (/[rRf]/.test(flags) && broad) return { verdict: "ask", reason: "大范围删除或删除工作目录以外的内容" };
    }
    // Issue #72 C: find that deletes (or runs rm) starting outside the workspace.
    if (name === "find" && toks.some((t, i) => t === "-delete" || /^-(exec|execdir|ok|okdir)$/.test(t) && path.basename(toks[i + 1] ?? "") === "rm")) {
      const starts = toks.slice(1, Math.max(1, toks.findIndex((t, i) => i > 0 && /^[-(!]/.test(t))));
      if (starts.some((t) => t === "/" || escapes(t, root, home))) return { verdict: "ask", reason: "大范围删除或删除工作目录以外的内容" };
    }
  }

  // Redirections that write somewhere other than /dev/null or the workspace
  const redirects = [...cmd.matchAll(/(?:^|[^<>&\d])(?:\d|&)?>{1,2}\s*([^\s;&|]+)/g)].map((m) => m[1]);
  for (const target of redirects) {
    if (target === "/dev/null" || target.startsWith("&")) continue;
    if (escapes(target, root, home)) return { verdict: "ask", reason: "写入工作目录以外的位置" };
  }

  // Anything with substitutions, process substitution or here-docs can't be read by these rules.
  if (/\$\(|`|<\(|>\(|<<|\beval\b|\bexec\b|\bxargs\b|\bsource\b|(^|[;&|(]\s*)\.\s/.test(cmd)) {
    return { verdict: "unknown", reason: "命令里有替换或动态执行，规则判断不了" };
  }
  const writesFiles = redirects.some((t) => t !== "/dev/null" && !t.startsWith("&"));
  if (!writesFiles && segments(cmd).every((s) => safeSegment(s, root, home))) {
    return { verdict: "allow", reason: "只读或常规的项目命令" };
  }
  return { verdict: "unknown", reason: "规则判断不了" };
}
