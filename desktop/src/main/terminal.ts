// The user's own terminal inside the app (embedded terminal panel). It runs on this computer in the session's
// working folder, like a terminal the user opens themselves: it is not a tool, Claude and the server can neither open
// nor read it, and nothing typed or printed in it is sent anywhere. Only the window (the user's clicks and keys)
// drives it, through the IPC handlers in index.ts.
import { commandEnvironment } from "../../../src/client/command-environment";

/** What this module needs from node-pty (injected so tests can use a fake). */
export interface PtyProcess {
  readonly pid: number;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}
export type PtySpawn = (file: string, args: string[], options: { name: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv }) => PtyProcess;

export type TerminalEvent =
  | { type: "terminal_data"; id: string; data: string }
  | { type: "terminal_exit"; id: string; exitCode: number };

/** Terminals open at once; each is a shell process the user started. */
export const MAX_TERMINALS = 8;
/** Output kept per terminal so a reloaded window can show what was there. */
export const SCROLLBACK_CHARS = 256 * 1024;
/** One input message (keys, or a pasted command) at most. */
export const MAX_INPUT_CHARS = 64 * 1024;
/** Output reaches the window at most this often per terminal (a busy command prints thousands of chunks). */
export const OUTPUT_BATCH_MS = 16;
/** A shell that ignores the hangup on close is killed after this. */
export const KILL_GRACE_MS = 3000;

interface Entry { id: string; cwd: string; pty: PtyProcess; scrollback: string; pending: string; timer?: NodeJS.Timeout; exited: boolean; killTimer?: NodeJS.Timeout }

/** The user's login shell, started as an interactive login shell (its profile sets PATH as in Terminal). */
export function defaultShell(env: NodeJS.ProcessEnv = process.env, platform = process.platform): { file: string; args: string[] } {
  if (platform === "win32") return { file: env.COMSPEC && /powershell|pwsh/i.test(env.COMSPEC) ? env.COMSPEC : "powershell.exe", args: ["-NoLogo"] };
  const shell = env.SHELL && env.SHELL.startsWith("/") ? env.SHELL : platform === "darwin" ? "/bin/zsh" : "/bin/bash";
  return { file: shell, args: ["-l"] };
}

/** The environment of the user's commands (the server's secrets removed), with what a terminal emulator sets. */
export function terminalEnvironment(base: NodeJS.ProcessEnv = commandEnvironment()): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "heyClaude" };
  // Electron's own switches must not reach programs the user runs (an `electron` they start would act as Node).
  for (const name of Object.keys(env)) if (/^ELECTRON_/i.test(name)) delete env[name];
  return env;
}

const validSize = (value: unknown, max: number) => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;

export class TerminalManager {
  private terminals = new Map<string, Entry>();
  private nextId = 1;

  constructor(private spawn: PtySpawn, private emit: (event: TerminalEvent) => void,
    private options: { shell?: () => { file: string; args: string[] }; env?: () => NodeJS.ProcessEnv; now?: () => number } = {}) {}

  get count() { return this.terminals.size; }

  /** Starts a shell in `cwd` (already resolved and checked by the caller: the session's working folder). */
  open(cwd: string, cols = 80, rows = 24): { id: string; cwd: string } {
    if (this.terminals.size >= MAX_TERMINALS) throw new Error(`同时最多打开 ${MAX_TERMINALS} 个终端，请先关掉不用的。`);
    const shell = (this.options.shell ?? defaultShell)();
    const pty = this.spawn(shell.file, shell.args, {
      name: "xterm-256color", cols: validSize(cols, 1000) ? cols : 80, rows: validSize(rows, 500) ? rows : 24,
      cwd, env: (this.options.env ?? terminalEnvironment)(),
    });
    const id = `t${this.nextId++}`;
    const entry: Entry = { id, cwd, pty, scrollback: "", pending: "", exited: false };
    this.terminals.set(id, entry);
    pty.onData((data) => this.output(entry, data));
    pty.onExit(({ exitCode }) => {
      entry.exited = true;
      clearTimeout(entry.killTimer);
      this.flush(entry);
      this.terminals.delete(id);
      this.emit({ type: "terminal_exit", id, exitCode });
    });
    return { id, cwd };
  }

  /** Keys and pastes from the window. Never called for anything the model or the server produced. */
  write(id: string, data: unknown) {
    const entry = this.terminals.get(String(id));
    if (!entry || entry.exited || typeof data !== "string" || !data) return;
    if (data.length > MAX_INPUT_CHARS) throw new Error("一次输入的内容太长。");
    entry.pty.write(data);
  }

  resize(id: string, cols: unknown, rows: unknown) {
    const entry = this.terminals.get(String(id));
    if (!entry || entry.exited || !validSize(cols, 1000) || !validSize(rows, 500)) return;
    try { entry.pty.resize(cols as number, rows as number); } catch { /* the shell is exiting */ }
  }

  /** What the terminal printed so far (its last SCROLLBACK_CHARS), for a window that was reloaded. */
  scrollback(id: string): string | undefined {
    const entry = this.terminals.get(String(id));
    if (!entry) return undefined;
    this.flush(entry);
    return entry.scrollback;
  }

  close(id: string) {
    const entry = this.terminals.get(String(id));
    if (!entry || entry.exited) return;
    try { entry.pty.kill(); } catch { /* already gone */ }
    // A shell that ignores the hangup (or a foreground program that keeps the pty) is ended after the grace period.
    entry.killTimer = setTimeout(() => { if (!entry.exited) { try { entry.pty.kill(process.platform === "win32" ? undefined : "SIGKILL"); } catch { /* gone */ } } }, KILL_GRACE_MS);
    entry.killTimer.unref?.();
  }

  /** Quitting the app ends every terminal it started. */
  closeAll() { for (const id of [...this.terminals.keys()]) this.close(id); }

  list(): Array<{ id: string; cwd: string }> { return [...this.terminals.values()].map(({ id, cwd }) => ({ id, cwd })); }

  private output(entry: Entry, data: string) {
    entry.scrollback = (entry.scrollback + data).slice(-SCROLLBACK_CHARS);
    entry.pending += data;
    if (entry.timer) return;
    entry.timer = setTimeout(() => this.flush(entry), OUTPUT_BATCH_MS);
    entry.timer.unref?.();
  }

  private flush(entry: Entry) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    if (!entry.pending) return;
    const data = entry.pending;
    entry.pending = "";
    this.emit({ type: "terminal_data", id: entry.id, data });
  }
}
