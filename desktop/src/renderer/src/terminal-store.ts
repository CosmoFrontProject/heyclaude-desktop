// The embedded terminal's window side: one xterm per conversation, kept while the app runs so switching conversations
// or hiding the panel keeps the shell and what it printed. The shell itself lives in the main process (terminal.ts).
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { MainEvent } from "../../shared/types";
import { terminalCommand, terminalInput } from "../../shared/terminal-command";
import { setVisible, terminalChanged } from "./terminal-visibility";

const api = window.heyclaude;

export interface TerminalInstance {
  sessionId: string;
  term: Terminal;
  fit: FitAddon;
  /** The element xterm draws into; moved into whichever panel shows this conversation. */
  host: HTMLDivElement;
  id?: string;
  cwd?: string;
  starting?: Promise<string>;
  exited: boolean;
}

const instances = new Map<string, TerminalInstance>();
const byId = new Map<string, TerminalInstance>();
let listening = false;
const changed = terminalChanged;

function listen() {
  if (listening) return;
  listening = true;
  // 外观 can change while terminals are open (settings, or the system's appearance): recolour every one of them.
  if (typeof window.matchMedia === "function") window.matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => {
    for (const instance of instances.values()) instance.term.options.theme = dark() ? THEME_DARK : THEME_LIGHT;
  });
  api.onEvent((e: MainEvent) => {
    if (e.type === "terminal_data") byId.get(e.id)?.term.write(e.data);
    else if (e.type === "terminal_exit") {
      const instance = byId.get(e.id);
      if (!instance) return;
      byId.delete(e.id);
      instance.exited = true;
      instance.id = undefined;
      instance.term.write(`\r\n\x1b[2m[进程已退出${e.exitCode ? `，退出码 ${e.exitCode}` : ""}。按任意键重新打开]\x1b[0m\r\n`);
      changed();
    }
  });
}

const THEME_DARK = { background: "#191919", foreground: "#eeeeee", cursor: "#eeeeee", selectionBackground: "#484848" };
const THEME_LIGHT = { background: "#ffffff", foreground: "#222222", cursor: "#222222", selectionBackground: "#dadada" };
const dark = () => typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;

export function terminalFor(sessionId: string): TerminalInstance {
  listen();
  let instance = instances.get(sessionId);
  if (instance) return instance;
  const term = new Terminal({
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", fontSize: 12.5, cursorBlink: true, scrollback: 5000,
    allowProposedApi: false, theme: dark() ? THEME_DARK : THEME_LIGHT,
    // Links a program prints (OSC 8) open nothing: the terminal is not a way for output to reach the browser.
    linkHandler: { activate: () => {} },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const host = document.createElement("div");
  host.className = "terminal-host";
  instance = { sessionId, term, fit, host, exited: false };
  const self = instance;
  term.onData((data) => {
    if (self.exited) { self.exited = false; term.reset(); void start(self).catch(() => {}); return; }
    if (self.id) void api.terminalInput(self.id, data).catch(() => {});
  });
  term.onResize(({ cols, rows }) => { if (self.id) void api.terminalResize(self.id, cols, rows).catch(() => {}); });
  instances.set(sessionId, instance);
  return instance;
}

/** Starts the shell for this conversation once (again after it exited). */
export function start(instance: TerminalInstance): Promise<string> {
  if (instance.id) return Promise.resolve(instance.id);
  instance.starting ??= api.terminalOpen(instance.sessionId, instance.term.cols, instance.term.rows).then(({ id, cwd }) => {
    instance.id = id;
    instance.cwd = cwd;
    instance.exited = false;
    byId.set(id, instance);
    changed();
    return id;
  }).finally(() => { instance.starting = undefined; });
  return instance.starting;
}

/** Ends the shell (the panel's 结束 button); the xterm stays, a key opens a new one. */
export async function stop(instance: TerminalInstance) {
  if (instance.id) await api.terminalClose(instance.id);
}

const waitFor = async (check: () => boolean, ms: number) => {
  for (const end = Date.now() + ms; !check() && Date.now() < end;) await new Promise((r) => setTimeout(r, 50));
  return check();
};

/**
 * "在终端运行": shows the terminal and types the command in without pressing Enter. Rejects (with the reason) a
 * command that would not land exactly as shown, or a multi-line one the shell would run line by line.
 */
export async function runInTerminal(sessionId: string, code: string): Promise<void> {
  const command = terminalCommand(code);
  if (!command.ok) throw new Error(command.reason);
  setVisible(sessionId, true);
  const instance = terminalFor(sessionId);
  const id = await start(instance);
  // A shell that has just started turns bracketed paste on with its first prompt.
  const bracketed = command.multiline ? await waitFor(() => instance.term.modes.bracketedPasteMode, 2000) : instance.term.modes.bracketedPasteMode;
  const input = terminalInput(command, bracketed);
  if (input === undefined) {
    await navigator.clipboard.writeText(command.text);
    throw new Error("这个 shell 没有打开括号粘贴，多行命令填进去会一行行直接执行，所以没有填。已复制到剪贴板，请确认后自己粘贴。");
  }
  await api.terminalInput(id, input);
  instance.term.focus();
}
