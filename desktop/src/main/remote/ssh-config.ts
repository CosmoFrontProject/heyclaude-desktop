import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface SshHost { destination: string; port?: number }

export function parseHost(value: string): SshHost {
  if (typeof value !== "string" || value.length > 255 || !value || /[\s\x00-\x1f\x7f=]/.test(value) || value.startsWith("-")) throw new Error("SSH 地址无效；请填写别名或 user@host[:port]");
  const match = /^(?:([A-Za-z0-9_][A-Za-z0-9_.-]*)@)?([A-Za-z0-9_][A-Za-z0-9_.-]*|\[[A-Fa-f0-9:]+\])(?::([0-9]{1,5}))?$/.exec(value);
  if (!match) throw new Error("SSH 地址无效；不接受空格、命令或 SSH 选项");
  const port = match[3] === undefined ? undefined : Number(match[3]);
  if (port !== undefined && (port < 1 || port > 65535)) throw new Error("SSH 端口必须介于 1 和 65535");
  return { destination: `${match[1] ? `${match[1]}@` : ""}${match[2].replace(/^\[|\]$/g, "")}`, port };
}

export function terminalSshCommand(value: string): string {
  const host = parseHost(value);
  return `ssh ${host.port ? `-p ${host.port} ` : ""}${host.destination}`;
}

/**
 * The environment ssh runs in. On Windows the app runs Git's MSYS ssh, which takes `~` (keys, known_hosts, and every
 * `~/…` path in the config) from HOME and, when HOME is unset, from HOMEDRIVE+HOMEPATH before USERPROFILE. Windows'
 * own ssh, the one people confirm a host key with in a terminal, always uses the profile folder, and so do the host
 * picker and the `-F` config above. Where the two differ (a home on a network drive, a HOME set for other tools) the
 * app's ssh did not see the host key the terminal stored and answered "Host key verification failed", or did not find
 * the key file. Measured 2026-11-27 on Win11 Arm64 with Git's OpenSSH 10.6p1; HOME set to the profile fixes each case.
 */
export function sshEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, home = os.homedir()): NodeJS.ProcessEnv {
  if (platform !== "win32") return env;
  // Windows names are case-insensitive and a copied environment may carry any spelling: keep exactly one.
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) if (key.toUpperCase() !== "HOME") next[key] = value;
  next.HOME = home;
  return next;
}

export function configWords(line: string): string[] {
  const words: string[] = [];
  let word = "", quote = "", escaped = false;
  for (const char of line) {
    if (escaped) { word += char; escaped = false; }
    else if (char === "\\") escaped = true;
    else if (quote) { if (char === quote) quote = ""; else word += char; }
    else if (char === '"' || char === "'") quote = char;
    else if (char === "#") break;
    else if (/\s/.test(char) || char === "=" && words.length === 0) { if (word) { words.push(word); word = ""; } }
    else word += char;
  }
  if (word) words.push(word);
  return words;
}

async function expand(pattern: string): Promise<string[]> {
  const absolute = path.resolve(pattern);
  const parts = absolute.slice(path.parse(absolute).root.length).split(path.sep).filter(Boolean);
  let paths = [path.parse(absolute).root];
  for (const part of parts) {
    if (!/[?*[]/.test(part)) { paths = paths.map((p) => path.join(p, part)); continue; }
    let re: RegExp;
    try { re = new RegExp(`^${part.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`); } catch { return []; }
    const next: string[] = [];
    for (const dir of paths) {
      let entries: string[]; try { entries = await fs.readdir(dir); } catch { continue; }
      next.push(...entries.sort().filter((name) => re.test(name)).map((name) => path.join(dir, name)));
    }
    paths = next.slice(0, 256);
  }
  return paths;
}

// Read only declarative SSH settings. Never execute Match exec, proxy commands or DNS lookups.
interface ConfigLine { key: string; args: string[]; included?: ConfigLine[] }

export async function readSshConfig(config = path.join(os.homedir(), ".ssh", "config"), home = os.homedir()) {
  let count = 0;
  const read = async (file: string, parents: string[]): Promise<ConfigLine[]> => {
    if (parents.length > 12 || count >= 256) return [];
    let real: string; try { real = await fs.realpath(file); } catch { return []; }
    if (parents.includes(real)) return [];
    count++;
    let body: string; try { if ((await fs.stat(real)).size > 1024 * 1024) return []; body = await fs.readFile(real, "utf8"); } catch { return []; }
    const lines: ConfigLine[] = [];
    for (const line of body.split(/\r?\n/)) {
      const [word, ...args] = configWords(line);
      if (args[0] === "=") args.shift();
      const key = word?.toLowerCase();
      if (key === "include") {
        const included: ConfigLine[] = [];
        for (const arg of args) {
          const pattern = arg.startsWith("~/") ? path.join(home, arg.slice(2)) : path.isAbsolute(arg) ? arg : path.join(home, ".ssh", arg);
          for (const file of await expand(pattern)) included.push(...await read(file, [...parents, real]));
        }
        lines.push({ key, args, included });
      } else if (["host", "match", "hostname", "port", "user"].includes(key)) lines.push({ key, args });
    }
    return lines;
  };
  return read(config, []);
}

export async function sshAliases(config?: string, home?: string): Promise<string[]> {
  const aliases = new Set<string>();
  function visit(lines: ConfigLine[]) {
    for (const { key, args, included } of lines) {
      if (included) visit(included);
      if (key === "host") for (const arg of args) {
        try { if (!arg.includes("@") && !arg.includes(":")) { parseHost(arg); aliases.add(arg); } } catch { /* Not a literal alias. */ }
      }
    }
  }
  visit(await readSshConfig(config, home));
  return [...aliases].sort();
}

function hostMatches(alias: string, patterns: string[]) {
  let matched = false;
  for (const pattern of patterns) {
    const negative = pattern.startsWith("!");
    const glob = negative ? pattern.slice(1) : pattern;
    const regex = Array.from(glob, (c) => c === "*" ? ".*" : c === "?" ? "." : /[a-z0-9_-]/i.test(c) ? c : "\\" + c).join("");
    if (new RegExp("^" + regex + "$", "i").test(alias)) {
      if (negative) return false;
      matched = true;
    }
  }
  return matched;
}

/** Comparable host key only. The real SSH connection still uses the original alias and its own master. */
function localUser() { try { return os.userInfo().username; } catch { return ""; } }

export function sshHostKey(value: string, config: ConfigLine[] = []): string {
  const { destination, port } = parseHost(value);
  const at = destination.indexOf("@");
  const alias = destination.slice(at + 1);
  const opts: Record<string, string | undefined> = { user: at < 0 ? undefined : destination.slice(0, at), port: port?.toString() };
  function visit(lines: ConfigLine[]) {
    let active = true;
    for (const { key, args, included } of lines) {
      if (key === "host") active = hostMatches(alias, args);
      else if (key === "match") active = false;
      else if (active && included) visit(included);
      else if (active && args.length === 1) opts[key] ??= args[0];
    }
  }
  visit(config);
  const hostname = opts.hostname?.replaceAll("%h", alias) ?? alias;
  // OpenSSH logs in as the local user when neither the destination nor the config names one.
  return JSON.stringify([opts.user ?? localUser(), hostname.toLowerCase(), Number(opts.port ?? 22)]);
}
