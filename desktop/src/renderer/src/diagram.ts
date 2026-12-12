// Mermaid diagrams in replies and in the Markdown preview. The diagram source is written by the model (or is a file in
// the workspace), so it is untrusted: mermaid runs with `securityLevel: "strict"` (its SVG goes through DOMPurify),
// without HTML labels, and a diagram cannot change those settings from its own `%%{init}%%` or front matter.
// mermaid itself (several MB) is imported when the first diagram is drawn, never at start-up.
import { createContext, useSyncExternalStore } from "react";
import type { MermaidConfig } from "mermaid";

export type ColorScheme = "light" | "dark";
export type DiagramResult =
  | { ok: true; svg: string }
  /** `syntax`: mermaid refused the text. `size`: too long to try. `unavailable`: mermaid itself did not load. */
  | { ok: false; reason: "syntax" | "size" | "empty" | "unavailable"; message?: string };

/** The part of mermaid this file uses (the tests pass a fake). */
export interface MermaidLike {
  initialize(config: Record<string, unknown>): void;
  render(id: string, text: string, container?: Element): Promise<{ svg: string }>;
}
/** Where mermaid measures and draws before the SVG is handed over; off screen, removed after every diagram. */
export interface Scratch<T> { open(): T; close(host: T): void }

/** Longer sources are shown as code: layout runs on the window's own thread. (mermaid's own limit is 50,000.) */
export const MAX_DIAGRAM_CHARS = 20_000;
const MAX_CACHED = 60;

/** Every diagram is drawn under this id; each place that shows it swaps in its own (see `diagramSvg`). */
export const DIAGRAM_ID = `hcd${Math.random().toString(36).slice(2, 10).padEnd(8, "0")}`;
let instances = 0;
export const nextDiagramId = () => `${DIAGRAM_ID}-${++instances}`;
/**
 * The SVG for one place in the document. mermaid scopes its styles and arrowheads by the SVG's id; two copies with
 * the same id would share them, and one of them being hidden would take the other's arrowheads away.
 */
export const diagramSvg = (svg: string, id: string) => svg.replaceAll(DIAGRAM_ID, id);
/**
 * The width mermaid drew the diagram at (the root element's `width`, in px), for fitting it to its column: a diagram
 * wider than the column is shown smaller, down to FIT_SCALE of its size, and scrolls inside its block only past that
 * (owner, 2026-11-27: a three-step flowchart lost its last box off the right edge). Undefined: shown as drawn.
 */
export const FIT_SCALE = 0.6;
export function diagramWidth(svg: string): number | undefined {
  const width = Number(/^\s*<svg\b[^>]*?\swidth="(\d+(?:\.\d+)?)(?:px)?"/.exec(svg)?.[1]);
  return Number.isFinite(width) && width > 0 ? width : undefined;
}

const DIAGRAM_TYPES = ["flowchart", "swimlane", "agentflow", "sequence", "gantt", "journey", "class", "state", "er", "pie", "quadrantChart", "xyChart",
  "requirement", "mindmap", "ishikawa", "kanban", "timeline", "gitGraph", "c4", "sankey", "block", "packet", "treeView", "architecture",
  "eventmodeling", "radar", "usecase", "venn", "cynefin"];
/**
 * Settings a diagram may not change from its own `%%{init}%%` or front matter: mermaid's own list, then HTML labels
 * and sanitising, free-form CSS, logging, and the colours (they follow the system's appearance; `style` and
 * `classDef` lines inside a diagram still work).
 */
export const LOCKED = ["secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges",
  "htmlLabels", "dompurifyConfig", "legacyMathML", "forceLegacyMathML", "themeCSS", "logLevel",
  "theme", "themeVariables", "darkMode", "fontFamily", "altFontFamily"];

export function mermaidConfig(scheme: ColorScheme, fontFamily?: string): Record<string, unknown> {
  const config: Record<string, unknown> = {
    startOnLoad: false,
    securityLevel: "strict",
    // Labels are SVG text, never HTML in a <foreignObject>.
    htmlLabels: false,
    // A diagram that fails throws; mermaid's "bomb" picture is never drawn.
    suppressErrorRendering: true,
    logLevel: "fatal",
    maxTextSize: MAX_DIAGRAM_CHARS,
    secure: LOCKED,
    theme: scheme === "dark" ? "dark" : "neutral",
    ...(fontFamily ? { fontFamily } : {}),
  };
  // Natural size: a wide diagram scrolls inside its block instead of being shrunk until it cannot be read.
  for (const type of DIAGRAM_TYPES) config[type] = { useMaxWidth: false };
  return config;
}

/** Whether a fenced block's source (from its opening fence to where the block ends) has its closing fence. */
export function fenceClosed(source: string): boolean {
  const lines = source.split(/\r?\n/);
  const open = /^(`{3,}|~{3,})/.exec(lines[0]);
  if (!open || lines.length < 2) return false;
  // Inside a quote or a list item the closing line still carries the container's prefix.
  const close = /^(`{3,}|~{3,})[ \t]*$/.exec(lines.at(-1)!.replace(/^[\s>]*/, ""));
  return !!close && close[1][0] === open[1][0] && close[1].length >= open[1].length;
}

/**
 * Draws diagrams one at a time and remembers the result per colour scheme and source text, failures included, so the
 * same text is never drawn twice. `render` never rejects.
 */
export function createDiagramRenderer<T = Element>(load: () => Promise<MermaidLike>, scratch: Scratch<T>, font: () => string | undefined = () => undefined) {
  const cache = new Map<string, DiagramResult>();
  const pending = new Map<string, Promise<DiagramResult>>();
  let api: Promise<MermaidLike> | undefined;
  let configured: ColorScheme | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const key = (code: string, scheme: ColorScheme) => `${scheme}\n${code}`;
  const keep = (k: string, result: DiagramResult) => {
    cache.set(k, result);
    if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
    return result;
  };

  async function draw(code: string, scheme: ColorScheme): Promise<DiagramResult> {
    let mermaid: MermaidLike;
    try { mermaid = await (api ??= load()); }
    catch { api = undefined; return { ok: false, reason: "unavailable" }; }
    let host: T | undefined;
    try {
      if (configured !== scheme) { mermaid.initialize(mermaidConfig(scheme, font())); configured = scheme; }
      host = scratch.open();
      const { svg } = await mermaid.render(DIAGRAM_ID, code, host as Element);
      if (typeof svg !== "string" || !svg.includes("<svg")) return { ok: false, reason: "syntax" };
      return { ok: true, svg };
    } catch (error) {
      return { ok: false, reason: "syntax", message: String((error as Error)?.message ?? error).slice(0, 300) };
    } finally {
      if (host !== undefined) scratch.close(host);
    }
  }

  return {
    /** A finished result for this text, if there is one. */
    peek(code: string, scheme: ColorScheme): DiagramResult | undefined {
      const k = key(code, scheme);
      const hit = cache.get(k);
      // Most recently used last: the oldest entry is the one dropped.
      if (hit) { cache.delete(k); cache.set(k, hit); }
      return hit;
    },
    render(code: string, scheme: ColorScheme): Promise<DiagramResult> {
      const k = key(code, scheme);
      const hit = cache.get(k);
      if (hit) return Promise.resolve(hit);
      if (!code.trim()) return Promise.resolve(keep(k, { ok: false, reason: "empty" }));
      if (code.length > MAX_DIAGRAM_CHARS) return Promise.resolve(keep(k, { ok: false, reason: "size" }));
      const running = pending.get(k);
      if (running) return running;
      const job = queue.then(() => draw(code, scheme)).then((result) => {
        pending.delete(k);
        // A failed load is tried again the next time a diagram is shown.
        return result.ok || result.reason !== "unavailable" ? keep(k, result) : result;
      });
      pending.set(k, job);
      queue = job;
      return job;
    },
  };
}

const pageScratch: Scratch<HTMLElement> = {
  open() {
    const host = document.createElement("div");
    host.className = "diagram-scratch";
    host.setAttribute("aria-hidden", "true");
    Object.assign(host.style, { position: "fixed", left: "-20000px", top: "0", width: "600px", visibility: "hidden", pointerEvents: "none", contain: "layout" });
    document.body.appendChild(host);
    return host;
  },
  close(host) { host.remove(); },
};

async function loadMermaid(): Promise<MermaidLike> {
  const mermaid = (await import("mermaid")).default;
  return {
    initialize: (config) => mermaid.initialize(config as MermaidConfig),
    render: (id, text, container) => mermaid.render(id, text, container),
  };
}

/** Labels are measured and shown in the app's own font. */
const appFont = () => getComputedStyle(document.documentElement).getPropertyValue("--sans").trim() || undefined;

export type DiagramRenderer = Pick<ReturnType<typeof createDiagramRenderer>, "peek" | "render">;
/** The window's one renderer; a test puts its own in the context. */
export const diagrams: DiagramRenderer = createDiagramRenderer(loadMermaid, pageScratch, appFont);
export const Diagrams = createContext<DiagramRenderer>(diagrams);

const DARK = "(prefers-color-scheme: dark)";
const media = () => typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(DARK) : undefined;
function watchScheme(changed: () => void) {
  const query = media();
  query?.addEventListener("change", changed);
  return () => query?.removeEventListener("change", changed);
}
/** The system's light or dark appearance, followed live (the app's colours come from the same media query). */
export function useColorScheme(): ColorScheme {
  return useSyncExternalStore(watchScheme, () => media()?.matches ? "dark" : "light", () => "light");
}
