// "在终端运行" (embedded terminal): a command from a code block in Claude's reply is typed into the user's terminal
// and left there; the user reads it and presses Enter. Model output is no authorization (CLAUDE.md), so what lands in
// the terminal must be exactly what the code block shows, and nothing in it may run by itself.

/** Longest command typed in at once. */
export const MAX_TERMINAL_COMMAND = 16 * 1024;

/** Languages whose code blocks get the button. */
export const SHELL_LANGUAGES: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "shell", "console", "shellsession", "fish", "powershell", "ps1", "pwsh", "bat", "cmd"]);

export type TerminalCommand = { ok: true; text: string; multiline: boolean } | { ok: false; reason: string };

// C0 controls except tab and newline, DEL, C1 controls; and the bidirectional overrides and isolates, which make the
// text read in a different order from the bytes the shell gets.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/;

/**
 * What the button may type in. A `console` / `shellsession` block's `$ ` prompts are not part of the command, so a
 * block written as a session is refused rather than guessed at. Trailing newlines go: pressing Enter is the user's.
 */
export function terminalCommand(code: string): TerminalCommand {
  const text = code.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  if (!text.trim()) return { ok: false, reason: "代码块是空的。" };
  if (text.length > MAX_TERMINAL_COMMAND) return { ok: false, reason: "命令太长，没有填进终端。请复制后自己粘贴。" };
  if (HIDDEN.test(text)) return { ok: false, reason: "命令里有控制字符或改变文字方向的不可见字符，显示的内容和实际执行的可能不同，没有填进终端。" };
  return { ok: true, text, multiline: text.includes("\n") || text.includes("\t") };
}

/**
 * The bytes typed into the terminal. With bracketed paste on (the shell said it reads pastes as text), newlines and
 * tabs inside are part of the text; the closing marker cannot appear (terminalCommand refused ESC). Without it, a
 * newline would press Enter and a tab would complete, so only a single line without tabs is typed as is.
 */
export function terminalInput(command: Extract<TerminalCommand, { ok: true }>, bracketedPaste: boolean): string | undefined {
  if (bracketedPaste) return `\x1b[200~${command.text.replace(/\n/g, "\r")}\x1b[201~`;
  return command.multiline ? undefined : command.text;
}
