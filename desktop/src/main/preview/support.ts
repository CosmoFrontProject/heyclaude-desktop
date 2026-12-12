// Local UI: the parts with no Electron in them (unit-tested in test/preview.test.ts).
import { PREVIEW_CONSOLE_ENTRIES, PREVIEW_CONSOLE_ENTRY_CHARS, PREVIEW_INPUT_BUDGET_MS, PREVIEW_MAX_ACTIONS, PREVIEW_MAX_WAIT_MS, SCREENSHOT_MAX_EDGE } from "../../../../src/limits";

// ---- console ----
export type ConsoleLevel = "log" | "info" | "warning" | "error";
export interface ConsoleEntry { level: ConsoleLevel; source: "console" | "exception" | "network" | "blocked" | "browser"; text: string }

/** The most recent console messages, exceptions, failed and blocked requests of one preview. */
export class ConsoleLog {
  private entries: ConsoleEntry[] = [];
  private dropped = 0;
  errors = 0;
  constructor(private readonly max = PREVIEW_CONSOLE_ENTRIES, private readonly maxChars = PREVIEW_CONSOLE_ENTRY_CHARS) {}
  push(level: ConsoleLevel, source: ConsoleEntry["source"], text: string) {
    const flat = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ");
    this.entries.push({ level, source, text: flat.length > this.maxChars ? `${flat.slice(0, this.maxChars)}… [${flat.length - this.maxChars} more characters]` : flat });
    if (level === "error") this.errors++;
    if (this.entries.length > this.max) { this.entries.shift(); this.dropped++; }
  }
  clear() { this.entries = []; this.dropped = 0; this.errors = 0; }
  read(errorsOnly = false): string {
    const shown = errorsOnly ? this.entries.filter((e) => e.level === "error") : this.entries;
    if (!shown.length) return errorsOnly ? "(no errors)" : "(no console output)";
    return (this.dropped ? `[${this.dropped} older entries dropped]\n` : "") + shown.map((e) => `[${e.level}${e.source === "console" ? "" : ` ${e.source}`}] ${e.text}`).join("\n");
  }
}

// ---- coordinates ----
/** A screenshot's size for a viewport in CSS pixels: never larger than the page, long edge at most SCREENSHOT_MAX_EDGE. */
export function screenshotScale(cssWidth: number, cssHeight: number, maxEdge = SCREENSHOT_MAX_EDGE): number {
  const edge = Math.max(cssWidth, cssHeight);
  return edge > maxEdge ? maxEdge / edge : 1;
}
export const screenshotSize = (cssWidth: number, cssHeight: number, maxEdge = SCREENSHOT_MAX_EDGE) => {
  const scale = screenshotScale(cssWidth, cssHeight, maxEdge);
  return { width: Math.max(1, Math.round(cssWidth * scale)), height: Math.max(1, Math.round(cssHeight * scale)), scale };
};
/** A point the model read off a screenshot, as page (CSS) coordinates. */
export const toPagePoint = (x: number, y: number, scale: number) => ({ x: x / scale, y: y / scale });

// ---- keys ----
export interface KeyInfo { key: string; code: string; keyCode: number; text?: string }
const NAMED: Record<string, KeyInfo> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" }, Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 }, Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 }, " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 }, ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 }, ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  Home: { key: "Home", code: "Home", keyCode: 36 }, End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 }, PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16 }, Control: { key: "Control", code: "ControlLeft", keyCode: 17 },
  Alt: { key: "Alt", code: "AltLeft", keyCode: 18 }, Meta: { key: "Meta", code: "MetaLeft", keyCode: 91 },
};
const ALIASES: Record<string, string> = { space: " ", spacebar: " ", esc: "Escape", return: "Enter", left: "ArrowLeft", right: "ArrowRight", up: "ArrowUp", down: "ArrowDown",
  ctrl: "Control", cmd: "Meta", command: "Meta", option: "Alt", del: "Delete" };
const PUNCTUATION: Record<string, [string, number]> = { "-": ["Minus", 189], "=": ["Equal", 187], "[": ["BracketLeft", 219], "]": ["BracketRight", 221], "\\": ["Backslash", 220],
  ";": ["Semicolon", 186], "'": ["Quote", 222], ",": ["Comma", 188], ".": ["Period", 190], "/": ["Slash", 191], "`": ["Backquote", 192] };

/** A KeyboardEvent.key value (or a common alias) as the fields a key event needs; undefined for a name nobody knows. */
export function keyInfo(name: string): KeyInfo | undefined {
  const key = ALIASES[name.toLowerCase()] ?? name;
  const named = NAMED[key] ?? Object.values(NAMED).find((k) => k.key.toLowerCase() === key.toLowerCase());
  if (named) return named;
  const fn = /^f([1-9]|1[0-2])$/i.exec(key);
  if (fn) return { key: `F${fn[1]}`, code: `F${fn[1]}`, keyCode: 111 + Number(fn[1]) };
  if ([...key].length !== 1) return undefined;
  if (/^[a-z]$/i.test(key)) return { key, code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0), text: key };
  if (/^[0-9]$/.test(key)) return { key, code: `Digit${key}`, keyCode: 48 + Number(key), text: key };
  const p = PUNCTUATION[key];
  return p ? { key, code: p[0], keyCode: p[1], text: key } : { key, code: "", keyCode: 0, text: key };
}
export const MODIFIER_BITS: Record<string, number> = { alt: 1, control: 2, meta: 4, shift: 8 };

// ---- actions ----
export type MouseButton = "left" | "right" | "middle";
export type PreviewAction =
  | { type: "click"; x?: number; y?: number; selector?: string; button: MouseButton; count: number }
  | { type: "move" | "mouse_down" | "mouse_up"; x?: number; y?: number; selector?: string; button: MouseButton }
  | { type: "scroll"; x?: number; y?: number; selector?: string; dx: number; dy: number }
  | { type: "key"; key: KeyInfo; modifiers: number; holdMs: number }
  | { type: "key_down" | "key_up"; key: KeyInfo; modifiers: number }
  | { type: "type"; text: string }
  | { type: "wait"; ms: number }
  | { type: "reload" };

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
/** Check a preview_input call before anything is sent to the page. Throws an Error the model can act on. */
export function parseActions(raw: unknown): PreviewAction[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > PREVIEW_MAX_ACTIONS) throw new Error(`actions must be a list of 1-${PREVIEW_MAX_ACTIONS} actions.`);
  let budget = 0;
  const actions = raw.map((entry, index): PreviewAction => {
    const a = (entry ?? {}) as Record<string, unknown>, at = `actions[${index}] (${String(a.type)})`;
    const target = () => {
      const selector = typeof a.selector === "string" && a.selector.trim() ? a.selector : undefined;
      if (!selector && !(finite(a.x) && finite(a.y))) throw new Error(`${at}: give x and y (pixels of the latest screenshot) or a selector.`);
      return selector ? { selector } : { x: a.x as number, y: a.y as number };
    };
    const button = (a.button === "right" || a.button === "middle" ? a.button : "left") as MouseButton;
    const key = () => {
      const info = typeof a.key === "string" && a.key ? keyInfo(a.key) : undefined;
      if (!info) throw new Error(`${at}: unknown key ${JSON.stringify(a.key)}. Use a KeyboardEvent.key value such as ArrowLeft, Enter, Escape, " " or a single character.`);
      const modifiers = (Array.isArray(a.modifiers) ? a.modifiers : []).reduce((bits: number, m) => bits | (MODIFIER_BITS[String(m)] ?? 0), 0);
      return { key: info, modifiers };
    };
    const duration = (value: unknown) => Math.min(PREVIEW_MAX_WAIT_MS, Math.max(0, finite(value) ? Math.round(value) : 0));
    switch (a.type) {
      case "click": return { type: "click", ...target(), button, count: Math.min(3, Math.max(1, finite(a.count) ? Math.round(a.count) : 1)) };
      case "move": case "mouse_down": case "mouse_up": return { type: a.type, ...target(), button };
      case "scroll": {
        if (!finite(a.dx) && !finite(a.dy)) throw new Error(`${at}: give dx and/or dy in pixels.`);
        const selector = typeof a.selector === "string" && a.selector.trim() ? a.selector : undefined;
        return { type: "scroll", ...(selector ? { selector } : finite(a.x) && finite(a.y) ? { x: a.x, y: a.y } : {}), dx: finite(a.dx) ? a.dx : 0, dy: finite(a.dy) ? a.dy : 0 };
      }
      case "key": { const holdMs = duration(a.hold_ms); budget += holdMs; return { type: "key", ...key(), holdMs }; }
      case "key_down": case "key_up": return { type: a.type, ...key() };
      case "type": if (typeof a.text !== "string" || !a.text) throw new Error(`${at}: give the text to type.`); return { type: "type", text: a.text };
      case "wait": { const ms = duration(a.ms); budget += ms; return { type: "wait", ms }; }
      case "reload": return { type: "reload" };
      default: throw new Error(`${at}: unknown action type.`);
    }
  });
  if (budget > PREVIEW_INPUT_BUDGET_MS) throw new Error(`The waits and key holds of one call add up to ${budget} ms, above the ${PREVIEW_INPUT_BUDGET_MS} ms limit. Split it into several calls.`);
  return actions;
}

// ---- native windows ----
/**
 * The window a window_screenshot request means: titles containing the text (case-insensitive); an exact title first,
 * otherwise the first in the system's order (front to back).
 */
export function pickWindow<T extends { name: string }>(windows: readonly T[], query: string): { window?: T; matches: number } {
  const wanted = query.trim().toLowerCase();
  if (wanted.length < 2) return { matches: 0 };
  const matching = windows.filter((w) => w.name.toLowerCase().includes(wanted));
  return { window: matching.find((w) => w.name.trim().toLowerCase() === wanted) ?? matching[0], matches: matching.length };
}

// ---- images kept for the conversation's cards ----
/**
 * The pictures Claude was sent (preview screenshots, window captures), so the user can see them on the tool cards.
 * Memory only, never in the saved transcript; the oldest go first.
 */
export class ToolImageCache {
  private images = new Map<string, { mimeType: string; data: Buffer }>();
  private bytes = 0;
  constructor(private readonly maxImages = 20, private readonly maxBytes = 32 * 1024 * 1024) {}
  set(id: string, mimeType: string, data: Buffer) {
    this.delete(id);
    this.images.set(id, { mimeType, data });
    this.bytes += data.length;
    for (const oldest of this.images.keys()) {
      if (this.images.size <= this.maxImages && this.bytes <= this.maxBytes) break;
      if (oldest !== id) this.delete(oldest);
      else break;
    }
  }
  delete(id: string) {
    const image = this.images.get(id);
    if (image) { this.bytes -= image.data.length; this.images.delete(id); }
  }
  dataUrl(id: string): string | undefined {
    const image = this.images.get(id);
    return image && `data:${image.mimeType};base64,${image.data.toString("base64")}`;
  }
  get size() { return this.images.size; }
}
