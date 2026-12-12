import { useEffect, useState } from "react";
import type { ComposerHandle } from "../Composer";

export interface StartDraft { text: string; n: number }

/**
 * Plugins page → "创建插件" sends `heyclaude:create-plugin` { directory, text }. The app opens the start page in that
 * folder (onOpen) and the start page's composer gets the guide (applyStartDraft).
 */
export function useCreatePluginRequests(onOpen: (directory: string) => void): StartDraft | undefined {
  const [draft, setDraft] = useState<StartDraft>();
  useEffect(() => {
    const create = (e: Event) => {
      const { directory, text } = (e as CustomEvent<{ directory: string; text: string }>).detail;
      onOpen(directory);
      setDraft({ text, n: Date.now() });
    };
    window.addEventListener("heyclaude:create-plugin", create);
    return () => window.removeEventListener("heyclaude:create-plugin", create);
  });
  return draft;
}

/** Put the guide in the composer with the caret at the end (after "【我的需求】"), where the user's part goes. */
export function applyStartDraft(composer: ComposerHandle | null, draft: StartDraft | undefined) {
  if (!draft || !composer) return;
  composer.setDraft(draft.text);
  composer.focus();
  requestAnimationFrame(() => {
    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]');
    if (!input) return;
    input.setSelectionRange(input.value.length, input.value.length);
    input.scrollTop = input.scrollHeight;
  });
}
