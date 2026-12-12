import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { ComposerHandle } from "./Composer";

const api = window.heyclaude;

/**
 * Issues #20 and #83: the unsent text and images of one composer, kept on this computer by the main process (0600
 * files). `key` is the session ID, or "start" for the start page of the current server. Saving waits 300 ms after the
 * last change and happens at once when the composer goes away or the window is hidden or closed.
 */
export function useDraft(composer: RefObject<ComposerHandle | null>, key: string, owner: string | undefined, enabled = true) {
  const target = useRef({ key, owner });
  target.current = { key, owner };
  const typed = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const text = useRef<string | null>(null);
  const images = useRef<Uint8Array[] | null>(null);
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    const { key, owner } = target.current;
    if (text.current !== null) { void api.saveDraft(key, text.current, owner).catch(() => { /* drafts are best effort */ }); text.current = null; }
    if (images.current !== null) { const list = images.current; void Promise.resolve().then(() => api.saveDraftImages(key, list, owner)).catch(() => {}); images.current = null; }
  }, []);
  const later = useCallback(() => { typed.current = true; clearTimeout(timer.current); timer.current = setTimeout(flush, 300); }, [flush]);
  const onText = useCallback((value: string) => { text.current = value; later(); }, [later]);
  const onImages = useCallback((value: Uint8Array[]) => { images.current = value; later(); }, [later]);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void Promise.all([api.getDraft(key), Promise.resolve().then(() => api.getDraftImages(key)).catch(() => [] as Uint8Array[])]).then(([saved, pictures]) => {
      // Something typed or attached meanwhile wins: the saved draft is not merged into it.
      if (!active || typed.current || (!saved && !pictures.length)) return;
      composer.current?.restoreMessage(saved, pictures);
      typed.current = false; // putting the draft back is not a change of it
      text.current = null; images.current = null;
    }).catch(() => {});
    const hidden = () => { if (document.visibilityState === "hidden") flush(); };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);
    return () => {
      active = false;
      flush();
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("beforeunload", flush);
    };
  }, []);
  return { onText, onImages, flush };
}
