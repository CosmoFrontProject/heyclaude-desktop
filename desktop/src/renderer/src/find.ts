// Issue #20: find in the conversation (⌘F) and the file pane's line marker. Matches are painted with the CSS Custom
// Highlight API, so the DOM React renders is never changed. Folded rows are opened from the data: findItems() says
// which rows hold a match even while their text is not in the DOM yet.
import { createContext, useContext } from "react";
import type { ChatItem, ToolItem } from "../../shared/types";

/** Rows to open while find is active (their IDs), and the query. */
export interface FindState { query: string; reveal: ReadonlySet<string> }
const NONE: FindState = { query: "", reveal: new Set() };
export const FindContext = createContext<FindState>(NONE);
export const NO_FIND = NONE;

/** Whether find wants any of these rows open. Rows read the context, so only an active find re-renders them. */
export function useRevealed(...ids: Array<string | undefined>): boolean {
  const { reveal } = useContext(FindContext);
  return reveal.size > 0 && ids.some((id) => id !== undefined && reveal.has(id));
}

function toolText(item: ToolItem): string {
  const input = item.input as Record<string, unknown>;
  const fields = ["command", "path", "pattern", "url", "query", "description", "prompt", "title", "plan", "name", "id"]
    .map((key) => input[key]).filter((v) => typeof v === "string");
  return [...fields, item.result, item.diff, item.reason, item.liveOutput, item.delivery?.note].filter(Boolean).join("\n");
}

function itemText(item: ChatItem): string {
  switch (item.kind) {
    case "user": case "assistant": case "thinking": return item.text;
    case "tool": return toolText(item);
    case "event": return item.text;
    case "error": case "notice": return item.message;
    default: return "";
  }
}

/** Rows whose text holds the query (case-insensitive), with every subagent above them, so their cards open too. */
export function findItems(items: readonly ChatItem[], query: string): Set<string> {
  const needle = query.trim().toLocaleLowerCase();
  const out = new Set<string>();
  if (!needle) return out;
  const parents = new Map<string, string>();
  for (const item of items) if (item.kind === "tool" && item.parentId && item.parentId !== item.id) parents.set(item.id, item.parentId);
  for (const item of items) {
    if (!itemText(item).toLocaleLowerCase().includes(needle)) continue;
    for (let id: string | undefined = item.id, guard = 0; id && !out.has(id) && guard < 64; id = parents.get(id), guard++) out.add(id);
  }
  return out;
}

// `style`: a drawn diagram carries its stylesheet inside the SVG; that text is not on screen.
const SKIP = "textarea, input, select, style, [hidden], [aria-hidden=\"true\"], .find-bar, .message-copy, .copy-button, .code-toolbar";

function textNodes(root: Node, skip = SKIP): Text[] {
  const doc = root.ownerDocument ?? (root as Document);
  const nodes: Text[] = [];
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */, {
    acceptNode: (node) => (node.parentElement?.closest(skip) ? 2 /* FILTER_REJECT */ : 1 /* FILTER_ACCEPT */),
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
  return nodes;
}

/** Every case-insensitive match of `query` under `root`, in document order (at most `limit`). */
export function findRanges(root: Node, query: string, limit = 2000): Range[] {
  const needle = query.toLocaleLowerCase();
  if (!needle.trim()) return [];
  const doc = root.ownerDocument ?? (root as Document);
  const ranges: Range[] = [];
  for (const node of textNodes(root)) {
    const text = node.data;
    // Lower-casing can change a string's length (rare letters); then only exact-case matches are safe to map back.
    const lower = text.toLocaleLowerCase();
    const hay = lower.length === text.length ? lower : text;
    const word = lower.length === text.length ? needle : query;
    for (let at = hay.indexOf(word); at >= 0; at = hay.indexOf(word, at + word.length)) {
      const range = doc.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + word.length);
      ranges.push(range);
      if (ranges.length >= limit) return ranges;
    }
  }
  return ranges;
}

/** The text of line `line` (1-based) under `root` (a code element), as a Range. */
export function lineRange(root: Node, line: number): Range | null {
  if (!Number.isInteger(line) || line < 1) return null;
  const doc = root.ownerDocument ?? (root as Document);
  let current = 1;
  const nodes = textNodes(root, "[aria-hidden=\"true\"]");
  if (!nodes.length) return null;
  let start: { node: Text; offset: number } | undefined = line === 1 ? { node: nodes[0], offset: 0 } : undefined;
  for (const node of nodes) {
    for (let i = 0; i < node.data.length; i++) {
      if (node.data[i] !== "\n") continue;
      if (start) {
        const range = doc.createRange();
        range.setStart(start.node, start.offset);
        range.setEnd(node, i);
        return range;
      }
      current++;
      if (current === line) start = { node, offset: i + 1 };
    }
  }
  if (!start) return null;
  const last = nodes.at(-1)!;
  const range = doc.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(last, last.data.length);
  return range;
}

type HighlightRegistry = { set(name: string, value: unknown): void; delete(name: string): void };
/** CSS.highlights where the browser has it (Electron does; the tests' fake DOM does not). */
export function highlights(): { registry: HighlightRegistry; make: (ranges: Range[]) => unknown } | undefined {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const Highlight = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!css?.highlights || !Highlight) return undefined;
  return { registry: css.highlights, make: (ranges) => new Highlight(...ranges) };
}

/** Scroll `container` so the range sits about a third of the way down. */
export function scrollRangeIntoView(range: Range, container: HTMLElement) {
  // A long group has its own viewport. Reveal the matched line there before positioning the turn.
  const list = range.startContainer.parentElement?.closest<HTMLElement>(".multiple .operation-list");
  if (list && list.scrollHeight > list.clientHeight) {
    list.scrollTop += range.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientHeight / 3;
  }
  const rect = range.getBoundingClientRect();
  const box = container.getBoundingClientRect();
  container.scrollTop += rect.top - box.top - box.height / 3;
}
