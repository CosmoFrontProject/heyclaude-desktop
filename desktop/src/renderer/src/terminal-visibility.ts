// Which conversations show the embedded terminal panel. Kept apart from terminal-store.ts so the header and the code
// blocks can use it without loading xterm (loaded on first use).
import { createContext, useSyncExternalStore } from "react";

const visible = new Set<string>();
const listeners = new Set<() => void>();
export const terminalChanged = () => { for (const fn of [...listeners]) fn(); };
export function subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; }

export const isVisible = (sessionId: string) => visible.has(sessionId);
export function setVisible(sessionId: string, show: boolean) {
  if (show === visible.has(sessionId)) return;
  if (show) visible.add(sessionId); else visible.delete(sessionId);
  terminalChanged();
}
export function useTerminalVisible(sessionId: string | undefined) {
  return useSyncExternalStore(subscribe, () => !!sessionId && visible.has(sessionId));
}

/** "在终端运行" for code blocks in this conversation: types the command in, never presses Enter. Absent: no button. */
export const TerminalRunner = createContext<((code: string) => Promise<void>) | undefined>(undefined);
