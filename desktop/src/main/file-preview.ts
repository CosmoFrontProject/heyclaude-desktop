// File preview (the side pane): images, PDF and HTML are shown from the workspace through a private protocol. The
// window never gets a file path it could change: the main process checks the path with the executor's workspace rules
// (WorkspaceFiles), then hands out a random token for that one file. Markdown, CSV and JSON are text and are rendered
// in the window from readWorkspaceFile.
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const PREVIEW_SCHEME = "heyclaude-preview";
export type PreviewKind = "image" | "pdf" | "html";

const TYPES: Record<string, { kind: PreviewKind; mime: string }> = {
  png: { kind: "image", mime: "image/png" }, jpg: { kind: "image", mime: "image/jpeg" }, jpeg: { kind: "image", mime: "image/jpeg" },
  gif: { kind: "image", mime: "image/gif" }, webp: { kind: "image", mime: "image/webp" }, bmp: { kind: "image", mime: "image/bmp" },
  ico: { kind: "image", mime: "image/x-icon" },
  // An SVG shown through <img> runs no script and loads nothing (the browser treats it as a static image).
  svg: { kind: "image", mime: "image/svg+xml" },
  pdf: { kind: "pdf", mime: "application/pdf" },
  html: { kind: "html", mime: "text/html; charset=utf-8" }, htm: { kind: "html", mime: "text/html; charset=utf-8" },
};
/** Largest file served (a PDF of several hundred pages); larger ones show the reason instead. */
export const MAX_PREVIEW_BYTES: Record<PreviewKind, number> = { image: 30 * 1024 * 1024, pdf: 100 * 1024 * 1024, html: 5 * 1024 * 1024 };
/** Tokens kept at once and how long one stays valid. */
const MAX_TOKENS = 32;
const TOKEN_TTL_MS = 60 * 60 * 1000;

/**
 * An HTML preview shows the page as markup only: no script, no request to the network or the workspace (so a page
 * cannot report anything or fetch other files), inline styles and embedded data images allowed. The iframe adds the
 * sandbox on top (no scripts, forms, popups or navigation of the window).
 */
export const HTML_PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; form-action 'none'; base-uri 'none'";

/** Put before every HTML preview (see respond). */
export const HTML_PREVIEW_PREFIX = '<base target="_blank">';

export function previewType(file: string): { kind: PreviewKind; mime: string } | undefined {
  const extension = path.extname(file).slice(1).toLowerCase();
  return Object.hasOwn(TYPES, extension) ? TYPES[extension] : undefined;
}

interface Entry { absolute: string; mime: string; kind: PreviewKind; size: number; expires: number }

export class PreviewServer {
  private tokens = new Map<string, Entry>();

  constructor(private now: () => number = Date.now) {}

  /** A URL for one checked file (`absolute` came from WorkspaceFiles, never from the window). */
  register(absolute: string, size: number): { url: string; kind: PreviewKind; mime: string } {
    const type = previewType(absolute);
    if (!type) throw new Error("这种文件不能预览");
    if (size > MAX_PREVIEW_BYTES[type.kind]) throw new Error(`文件太大（超过 ${Math.round(MAX_PREVIEW_BYTES[type.kind] / 1024 / 1024)} MB），不预览。可以在编辑器或访达中打开。`);
    for (const [key, entry] of this.tokens) if (entry.expires <= this.now()) this.tokens.delete(key);
    while (this.tokens.size >= MAX_TOKENS) this.tokens.delete(this.tokens.keys().next().value!);
    const token = randomUUID();
    this.tokens.set(token, { absolute, size, expires: this.now() + TOKEN_TTL_MS, ...type });
    return { url: `${PREVIEW_SCHEME}://file/${token}`, ...type };
  }

  /** Forget every token (the window was reloaded, or the app quits). */
  clear() { this.tokens.clear(); }

  async respond(request: Request): Promise<Response> {
    let url: URL;
    try { url = new URL(request.url); } catch { return notFound(); }
    const token = url.hostname === "file" ? url.pathname.replace(/^\//, "") : "";
    const entry = this.tokens.get(token);
    if (request.method !== "GET" || !entry || entry.expires <= this.now()) return notFound();
    let bytes: Buffer;
    try {
      // O_NOFOLLOW: the file the token names cannot be swapped for a symlink after the check.
      const handle = await fs.open(entry.absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_PREVIEW_BYTES[entry.kind]) return notFound();
        bytes = await handle.readFile();
      } finally { await handle.close(); }
    } catch { return notFound(); }
    const headers: Record<string, string> = { "Content-Type": entry.mime, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    if (entry.kind === "html") {
      headers["Content-Security-Policy"] = HTML_PREVIEW_CSP;
      // Links target a new window, which the sandbox (no allow-popups) refuses: a click does nothing and the preview
      // stays, instead of the frame navigating into the blocked-navigation error page. The first <base> wins.
      bytes = Buffer.concat([Buffer.from(HTML_PREVIEW_PREFIX), bytes]);
    }
    return new Response(new Uint8Array(bytes), { status: 200, headers });
  }
}

const notFound = () => new Response("not found", { status: 404, headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });

/**
 * Navigations a subframe may make: only within the preview protocol and the PDF viewer's own frames. A link in an
 * HTML preview (or a PDF) never loads a web page or a local file inside the app.
 */
export function subframeMayNavigate(url: string): boolean {
  return url.startsWith(`${PREVIEW_SCHEME}://`) || url.startsWith("chrome-extension://") || url === "about:blank" || url.startsWith("about:srcdoc");
}
