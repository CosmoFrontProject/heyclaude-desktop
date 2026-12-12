import { useEffect, useRef, useState, type RefObject } from "react";
import { findRanges, highlights, scrollRangeIntoView } from "./find";

const ALL = "heyclaude-find";
const CURRENT = "heyclaude-find-current";

/**
 * Issue #20: ⌘F in the conversation. Matches are painted with CSS Custom Highlights (the DOM is not changed);
 * Enter / Shift+Enter go to the next / previous one; Esc or a press outside the bar closes it. Keys typed here never reach anything else, and
 * nothing here can approve a request. `revision` changes when rows change or open, so the matches are counted again.
 */
export function FindBar({ query, onQuery, onClose, root, scroller, revision, onJump, inputRef }: {
  query: string; onQuery: (q: string) => void; onClose: () => void;
  root: RefObject<HTMLElement | null>; scroller: RefObject<HTMLElement | null>; revision: unknown; onJump: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const ranges = useRef<Range[]>([]);
  const [count, setCount] = useState(0);
  const [index, setIndex] = useState(0);
  const indexRef = useRef(0);
  indexRef.current = index;
  const revealed = useRef<HTMLElement | null>(null);
  // The first Enter after typing goes to the first match itself, not the one after it.
  const moved = useRef(false);

  // A settled (content-visibility) turn holding the current match is laid out while it is current.
  function reveal(range: Range | undefined) {
    const block = range?.startContainer.parentElement?.closest<HTMLElement>(".turn-block") ?? null;
    if (revealed.current && revealed.current !== block) delete revealed.current.dataset.findReveal;
    if (block) block.dataset.findReveal = "1";
    revealed.current = block;
  }

  function paint(current: number, scroll: boolean) {
    const api = highlights();
    const range = ranges.current[current];
    if (api) {
      api.registry.set(ALL, api.make(ranges.current));
      if (range) api.registry.set(CURRENT, api.make([range])); else api.registry.delete(CURRENT);
    }
    if (scroll && range && scroller.current) {
      reveal(range);
      onJump();
      scrollRangeIntoView(range, scroller.current);
    }
  }

  useEffect(() => {
    const timer = setTimeout(() => {
      ranges.current = root.current ? findRanges(root.current, query) : [];
      const next = Math.min(indexRef.current, Math.max(0, ranges.current.length - 1));
      setCount(ranges.current.length);
      setIndex(next);
      paint(next, false);
    }, 90);
    return () => clearTimeout(timer);
  }, [query, revision]);

  // A press anywhere outside the bar closes it, like other popovers: reading on or clicking the composer ends the search.
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const outside = (e: PointerEvent) => { if (bar.current && !bar.current.contains(e.target as Node)) onClose(); };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [onClose]);

  useEffect(() => () => {
    const api = highlights();
    api?.registry.delete(ALL);
    api?.registry.delete(CURRENT);
    if (revealed.current) delete revealed.current.dataset.findReveal;
  }, []);

  function go(step: number) {
    const total = ranges.current.length;
    if (!total) return;
    const next = moved.current ? (index + step + total) % total : step < 0 ? total - 1 : Math.min(index, total - 1);
    moved.current = true;
    setIndex(next);
    paint(next, true);
  }

  return <div ref={bar} className="find-bar" role="search" data-testid="find-bar">
    <input ref={inputRef} data-testid="find-input" aria-label="在对话中查找" placeholder="在对话中查找" value={query} autoFocus spellCheck={false}
      onChange={(e) => { setIndex(0); moved.current = false; onQuery(e.target.value); }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        // Every key handled here stays here: Esc must not also stop the running turn.
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
        else if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); go(e.shiftKey ? -1 : 1); }
      }} />
    <span className="find-count" data-testid="find-count" aria-live="polite">{query.trim() ? count ? `${index + 1}/${count}` : "无结果" : ""}</span>
    <button aria-label="上一个" title="上一个（Shift+Enter）" disabled={!count} onClick={() => go(-1)}>‹</button>
    <button aria-label="下一个" title="下一个（Enter）" disabled={!count} onClick={() => go(1)}>›</button>
    <button aria-label="关闭查找" title="关闭（Esc）" onClick={onClose}>×</button>
  </div>;
}
