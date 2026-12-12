// Local UI: one preview browser window per conversation (ClientCapabilities.localUi, tools preview_*).
//
// A separate BrowserWindow, not a view inside the main window: a native view would cover the app's dialogs and menus,
// and a game needs a viewport of a known size. It is shown without taking focus (showInactive) and never focused by
// this code; only the user's own "显示" does that.
//
// Input, script and screenshots go through the DevTools protocol (webContents.debugger) rather than
// sendInputEvent / capturePage. Measured in Electron 45 on macOS (2026-12-07): with focus emulation the page believes it
// has focus while the window does not; key and mouse events arrive as trusted events; screenshots and
// requestAnimationFrame keep working while the window is hidden, covered or minimised; DevTools opened by the user on
// the same window does not detach it.
//
// The page is untrusted content: its own in-memory partition, sandboxed, no preload, no permissions, no downloads, no
// popups, and every request judged by net-policy.ts.
import { BrowserWindow, nativeImage, session, type Session as ElectronSession } from "electron";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { ImageMimeType, ToolResult, ToolResultContentBlock } from "../../../../src/protocol";
import { PREVIEW_DEFAULT_SIZE, PREVIEW_EVAL_TIMEOUT_MS, PREVIEW_LOAD_TIMEOUT_MS, PREVIEW_MAX_EDGE, PREVIEW_MAX_WINDOWS, PREVIEW_MIN_EDGE, PREVIEW_SNAPSHOT_ELEMENTS, SCREENSHOT_PNG_MAX_BYTES } from "../../../../src/limits";
import { imageInfo } from "../../../../src/client/images";
import { grantCovers, isLoopbackHost, judgePreviewRequest, previewHost, type RequestVerdict } from "./net-policy";
import { ConsoleLog, parseActions, screenshotSize, toPagePoint, type ConsoleLevel, type KeyInfo, type MouseButton } from "./support";
import type { PreviewFactory, PreviewHandle, PreviewState, PreviewTool } from "./types";

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); }
  signal?.addEventListener("abort", done, { once: true });
});
const withTimeout = <T>(work: Promise<T>, ms: number, what: string) => {
  let timer: NodeJS.Timeout;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms); })])
    .finally(() => clearTimeout(timer));
};
const clipUrl = (url: string) => url.length > 300 ? `${url.slice(0, 300)}…` : url;
const BUTTON_BIT: Record<MouseButton, number> = { left: 1, right: 2, middle: 4 };
const VERDICT_TTL_MS = 5000;
const NOT_OPEN = "No preview is open. Call preview_open first.";

/** Encode an image for a tool result: at most width×height, PNG unless that is large. */
export function encodeScreenshot(image: Electron.NativeImage, width: number, height: number): Extract<ToolResultContentBlock, { type: "image" }> & { bytes: Buffer } {
  const size = image.getSize();
  const fitted = size.width === width && size.height === height ? image : image.resize({ width, height, quality: "best" });
  let bytes = fitted.toPNG(), mimeType: ImageMimeType = "image/png";
  if (bytes.length > SCREENSHOT_PNG_MAX_BYTES) { bytes = fitted.toJPEG(85); mimeType = "image/jpeg"; }
  const info = imageInfo(bytes);
  return { type: "image", data: bytes.toString("base64"), mimeType, width: info?.width ?? width, height: info?.height ?? height, bytes };
}

/** Runs in the page (stringified): what preview_snapshot reports. `scale` turns page points into screenshot pixels. */
function collectSnapshot({ max, scale, textChars }: { max: number; scale: number; textChars: number }) {
  const selectorOf = (el: Element): string => {
    const unique = (node: Element) => !!node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1;
    if (unique(el)) return `#${CSS.escape(el.id)}`;
    const parts: string[] = [];
    for (let node: Element | null = el; node && node !== document.documentElement; node = node.parentElement) {
      if (node !== el && unique(node)) { parts.unshift(`#${CSS.escape(node.id)}`); break; }
      const tag = node.tagName.toLowerCase(), current: Element = node;
      const same = node.parentElement ? [...node.parentElement.children].filter((c) => c.tagName === current.tagName) : [];
      parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(node) + 1})` : tag);
    }
    return parts.join(" > ");
  };
  const labelOf = (el: Element) => {
    const e = el as HTMLInputElement;
    return (el.getAttribute("aria-label") || (el as HTMLElement).innerText || (e.type === "password" ? "" : e.value) || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || "")
      .replace(/\s+/g, " ").trim().slice(0, 80);
  };
  const found = document.querySelectorAll("a[href],button,input,select,textarea,summary,canvas,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[onclick],[tabindex]:not([tabindex='-1']),[contenteditable=true]");
  const elements: Array<{ tag: string; role: string; label: string; selector: string; x: number; y: number; disabled: boolean }> = [];
  let more = 0, offscreen = 0;
  for (const el of found) {
    const r = el.getBoundingClientRect(), style = getComputedStyle(el);
    if (r.width < 1 || r.height < 1 || style.visibility === "hidden" || style.display === "none") continue;
    if (r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) { offscreen++; continue; }
    if (elements.length >= max) { more++; continue; }
    const input = el as HTMLInputElement;
    elements.push({ tag: el.tagName.toLowerCase() + (el.tagName === "INPUT" && input.type ? `[${input.type}]` : ""), role: el.getAttribute("role") || "", label: labelOf(el), selector: selectorOf(el),
      x: Math.round((r.left + r.width / 2) * scale), y: Math.round((r.top + r.height / 2) * scale), disabled: !!input.disabled });
  }
  const text = document.body ? document.body.innerText : "";
  const active = document.activeElement;
  return { url: location.href, title: document.title, viewport: [innerWidth, innerHeight], scroll: [Math.round(scrollX), Math.round(scrollY)],
    page: [document.documentElement.scrollWidth, document.documentElement.scrollHeight], text: text.slice(0, textChars), textLength: text.length,
    elements, more, offscreen, focused: active && active !== document.body ? selectorOf(active) : "" };
}

/** Runs in the page: the centre of the element a selector names, scrolled into view. */
function locate(selector: string) {
  let el: Element | null;
  try { el = document.querySelector(selector); } catch { return "invalid"; }
  if (!el) return null;
  el.scrollIntoView({ block: "center", inline: "center" });
  const r = el.getBoundingClientRect();
  return [r.left + r.width / 2, r.top + r.height / 2];
}

class Preview implements PreviewHandle {
  private win?: BrowserWindow;
  private ses?: ElectronSession;
  private grants = new Set<string>();
  private log = new ConsoleLog();
  private requests = new Map<string, string>();
  private verdicts = new Map<string, { at: number; verdict: Promise<RequestVerdict> }>();
  private status?: number;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly manager: PreviewManager, private readonly options: { title: () => string; changed: () => void }) {}

  state(): PreviewState | undefined {
    if (!this.win || this.win.isDestroyed()) return undefined;
    const url = this.win.webContents.getURL();
    return { url, host: (() => { try { return new URL(url).host; } catch { return ""; } })() };
  }

  show() {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  close() { if (this.win && !this.win.isDestroyed()) this.win.destroy(); }

  /** One call at a time: input sequences and screenshots of the same page must not interleave. */
  run(name: PreviewTool, input: Record<string, unknown>, options: { allowPrivateHost?: string; signal?: AbortSignal } = {}): Promise<ToolResult> {
    const next = this.queue.then(() => this.dispatch(name, input, options)).catch((error): ToolResult => ({ text: String((error as Error)?.message ?? error), isError: true }));
    this.queue = next;
    return next;
  }

  private async dispatch(name: PreviewTool, input: Record<string, unknown>, options: { allowPrivateHost?: string; signal?: AbortSignal }): Promise<ToolResult> {
    if (name === "preview_open") return this.open(input, options.allowPrivateHost);
    if (name === "preview_close") {
      if (!this.live()) return { text: "No preview is open." };
      this.close();
      return { text: "Preview closed." };
    }
    if (!this.live()) return { text: NOT_OPEN, isError: true };
    switch (name) {
      case "preview_screenshot": return this.withShot([]);
      case "preview_snapshot": return this.snapshot();
      case "preview_console": {
        const text = this.log.read(input.errors_only === true);
        if (input.clear === true) this.log.clear();
        return { text };
      }
      case "preview_input": return this.input(input, options.signal);
      case "preview_eval": return this.evalExpression(input);
    }
  }

  private live() { return !!this.win && !this.win.isDestroyed(); }

  // ---- window ----
  private windowTitle(host?: string) { return `预览${host ? ` · ${host}` : ""} — ${this.options.title()}`; }

  private ensureWindow(width?: number, height?: number): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) {
      if (width && height) this.win.setContentSize(width, height);
      return this.win;
    }
    this.manager.reserve(this);
    try {
      const ses = session.fromPartition(`preview-${randomUUID()}`, { cache: false });
      this.lockDown(ses);
      const win = new BrowserWindow({
        show: false, useContentSize: true, width: width ?? PREVIEW_DEFAULT_SIZE.width, height: height ?? PREVIEW_DEFAULT_SIZE.height, minWidth: 200, minHeight: 150,
        title: this.windowTitle(), autoHideMenuBar: true, focusable: !this.manager.testing,
        webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, plugins: false, webviewTag: false,
          disableDialogs: true, backgroundThrottling: false, spellcheck: false },
      });
      this.win = win; this.ses = ses;
      const wc = win.webContents;
      win.on("page-title-updated", (event) => event.preventDefault());
      win.on("closed", () => this.closed(win, ses));
      wc.setWindowOpenHandler(({ url }) => { this.log.push("warning", "blocked", `popup ${clipUrl(url)}: new windows are not opened in the preview`); return { action: "deny" }; });
      wc.on("will-prevent-unload", (event) => event.preventDefault());
      wc.on("select-bluetooth-device", (event, _devices, callback) => { event.preventDefault(); callback(""); });
      wc.on("render-process-gone", (_event, details) => this.log.push("error", "browser", `The page's process ended (${details.reason}).`));
      wc.on("did-navigate", (_event, url, status) => {
        this.status = status; this.retitle(url); this.options.changed();
        // Loopback is open to pages of this computer only: once the preview is on another site, that site's requests
        // to localhost are refused again (a public page probing local services).
        const host = previewHost(url);
        if (host && !isLoopbackHost(host) && [...this.grants].some(isLoopbackHost)) {
          for (const granted of [...this.grants]) if (isLoopbackHost(granted)) this.grants.delete(granted);
          this.verdicts.clear();
        }
      });
      wc.on("did-navigate-in-page", (_event, url, isMainFrame) => { if (isMainFrame) { this.retitle(url); this.options.changed(); } });
      wc.debugger.on("message", (_event, method, params) => this.onProtocolEvent(method, params));
      // Shown without activating it: the user's keys keep going where they were.
      win.showInactive();
      return win;
    } catch (error) {
      this.manager.release(this);
      throw error;
    }
  }

  private retitle(url: string) {
    if (this.win && !this.win.isDestroyed()) this.win.setTitle(this.windowTitle((() => { try { return new URL(url).host; } catch { return undefined; } })()));
  }

  private closed(win: BrowserWindow, ses: ElectronSession) {
    if (this.win !== win) return;
    this.win = undefined; this.ses = undefined;
    this.grants.clear(); this.verdicts.clear(); this.requests.clear(); this.log.clear(); this.status = undefined;
    void ses.clearStorageData().catch(() => {});
    this.manager.release(this);
    this.options.changed();
  }

  /** Everything the page's session may not do. */
  private lockDown(ses: ElectronSession) {
    ses.webRequest.onBeforeRequest((details, callback) => {
      // The DevTools front end the user may open on this window; a page cannot navigate to it.
      if (details.url.startsWith("devtools://")) return callback({});
      this.judge(details.url).then((verdict) => {
        if (!verdict.allow) this.log.push(details.resourceType === "mainFrame" ? "error" : "warning", "blocked", `${details.method} ${clipUrl(details.url)}: ${verdict.reason}`);
        callback({ cancel: !verdict.allow });
      }, () => callback({ cancel: true }));
    });
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.on("will-download", (event) => event.preventDefault());
    for (const picker of ["select-hid-device", "select-serial-port", "select-usb-device"] as const) {
      (ses as unknown as NodeJS.EventEmitter).on(picker, (event: Electron.Event, _details: unknown, callback: (id?: string) => void) => { event.preventDefault(); callback(); });
    }
  }

  private judge(raw: string): Promise<RequestVerdict> {
    let key = raw;
    try { const u = new URL(raw); key = u.protocol === "data:" || u.protocol === "blob:" ? u.protocol : `${u.protocol}//${u.username || u.password ? "@" : ""}${u.host}`; } catch { /* judged as invalid */ }
    const hit = this.verdicts.get(key), now = Date.now();
    if (hit && now - hit.at < VERDICT_TTL_MS) return hit.verdict;
    const verdict = judgePreviewRequest(raw, this.grants);
    if (this.verdicts.size > 500) this.verdicts.clear();
    this.verdicts.set(key, { at: now, verdict });
    return verdict;
  }

  // ---- DevTools protocol ----
  private async cdp<T = any>(method: string, params?: Record<string, unknown>): Promise<T> {
    const win = this.win;
    if (!win || win.isDestroyed()) throw new Error(NOT_OPEN);
    const d = win.webContents.debugger;
    if (!d.isAttached()) {
      d.attach("1.3");
      await Promise.all([d.sendCommand("Runtime.enable"), d.sendCommand("Page.enable"), d.sendCommand("Network.enable"), d.sendCommand("Log.enable"),
        d.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true })]);
    }
    return d.sendCommand(method, params) as Promise<T>;
  }

  private onProtocolEvent(method: string, params: any) {
    if (method === "Runtime.consoleAPICalled") {
      const level: ConsoleLevel = params.type === "error" || params.type === "assert" ? "error" : params.type === "warning" ? "warning" : params.type === "info" ? "info" : "log";
      const text = (params.args as Array<{ type: string; value?: unknown; description?: string }>).map((arg) =>
        arg.value !== undefined ? (typeof arg.value === "string" ? arg.value : JSON.stringify(arg.value)) : arg.description ?? arg.type).join(" ");
      this.log.push(level, "console", text);
    } else if (method === "Runtime.exceptionThrown") {
      const d = params.exceptionDetails ?? {};
      this.log.push("error", "exception", `${d.exception?.description ?? d.text ?? "Uncaught exception"}${d.url ? ` (${clipUrl(d.url)}:${(d.lineNumber ?? 0) + 1})` : ""}`);
    } else if (method === "Network.requestWillBeSent") {
      if (this.requests.size > 300) this.requests.delete(this.requests.keys().next().value!);
      this.requests.set(params.requestId, `${params.request?.method ?? "GET"} ${clipUrl(String(params.request?.url ?? ""))}`);
    } else if (method === "Network.responseReceived") {
      const status = Number(params.response?.status);
      if (status >= 400) this.log.push("error", "network", `HTTP ${status} ${this.requests.get(params.requestId) ?? clipUrl(String(params.response?.url ?? ""))}`);
    } else if (method === "Network.loadingFailed") {
      // Cancelled loads are navigations moving on; blocked ones were logged by the request filter with their reason.
      if (params.canceled || String(params.errorText).includes("ERR_BLOCKED_BY_CLIENT")) return;
      this.log.push("error", "network", `${this.requests.get(params.requestId) ?? "request"}: ${params.errorText}`);
    } else if (method === "Log.entryAdded") {
      const entry = params.entry ?? {};
      if (entry.source === "network" || (entry.level !== "error" && entry.level !== "warning")) return;
      this.log.push(entry.level, "browser", `${entry.text}${entry.url ? ` (${clipUrl(entry.url)})` : ""}`);
    }
  }

  private async evaluate(expression: string, awaitPromise: boolean, timeoutMs: number): Promise<{ value?: unknown; type?: string; description?: string; error?: string }> {
    const reply = await withTimeout(this.cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise, userGesture: true, timeout: timeoutMs }), timeoutMs + 1000, "The script");
    if (reply.exceptionDetails) return { error: reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text ?? "The script threw." };
    return { value: reply.result?.value, type: reply.result?.type, description: reply.result?.description };
  }

  private async viewport(): Promise<{ width: number; height: number }> {
    const metrics = await this.cdp("Page.getLayoutMetrics");
    const v = metrics.cssVisualViewport ?? metrics.visualViewport ?? {};
    const [fallbackWidth, fallbackHeight] = this.win!.getContentSize();
    return { width: Math.max(1, Math.round(v.clientWidth || fallbackWidth)), height: Math.max(1, Math.round(v.clientHeight || fallbackHeight)) };
  }

  // ---- tools ----
  private async open(input: Record<string, unknown>, allowPrivateHost?: string): Promise<ToolResult> {
    const raw = String(input.url ?? "");
    let url: URL;
    try { url = new URL(raw); } catch { return { text: `Not a valid URL: ${raw}`, isError: true }; }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { text: "preview_open takes http(s) URLs only. For a local file, serve its folder first (for example python3 -m http.server 8000 with bash run_in_background) and open http://localhost:8000/.", isError: true };
    }
    const host = previewHost(url.href) ?? "";
    // This computer's own addresses need no approval (owner's decision 2026-12-07); another private host needs the
    // user's, which the session passes here.
    const granting = (isLoopbackHost(host) || (!!allowPrivateHost && allowPrivateHost.toLowerCase() === host)) && !grantCovers(this.grants, host);
    const verdict = await judgePreviewRequest(url.href, granting ? [...this.grants, host] : this.grants);
    if (!verdict.allow) return { text: `Refused to open ${url.href}: ${verdict.reason}.`, isError: true };
    const edge = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? Math.min(PREVIEW_MAX_EDGE, Math.max(PREVIEW_MIN_EDGE, Math.round(value))) : undefined;
    const width = edge(input.width), height = edge(input.height);
    const fresh = !this.live();
    const win = this.ensureWindow(width && height ? width : undefined, width && height ? height : undefined);
    if (granting) { this.grants.add(host); this.verdicts.clear(); }
    // A new window gets a renderer first (an empty page): a debugger attached before there is one loses its target at
    // the first navigation ("target closed"). Attached from here on, so the page's own load-time errors are recorded.
    if (fresh) await win.loadURL("about:blank");
    await this.cdp("Page.enable");
    this.status = undefined;
    let failure: string | undefined;
    const loading = win.loadURL(url.href).then(() => false, (error: Error & { code?: string }) => {
      // A page that redirects itself while loading aborts the first navigation; that is not a failure.
      if (error.code !== "ERR_ABORTED") failure = error.code ? `${error.code}` : error.message;
      return false;
    });
    const timedOut = await Promise.race([loading, sleep(PREVIEW_LOAD_TIMEOUT_MS).then(() => true)]);
    if (!this.live()) return { text: "The preview window was closed while the page was loading.", isError: true };
    this.options.changed();
    if (failure) {
      return { text: `Could not load ${url.href}: ${failure}. If this is a local dev server, check that it is running and listening on that port (task_output), then call preview_open again.`, isError: true };
    }
    await sleep(250);
    const title = win.webContents.getTitle();
    // The system does not let a window outgrow the screen (a small display, or a large display scale).
    const [gotWidth, gotHeight] = win.getContentSize();
    return this.withShot([
      `Opened ${win.webContents.getURL()}${this.status ? ` (HTTP ${this.status})` : ""}`,
      ...(title ? [`Title: ${title}`] : []),
      ...(width && height && (gotWidth !== width || gotHeight !== height) ? [`The viewport is ${gotWidth}×${gotHeight}, not the ${width}×${height} asked for: the user's screen has no room for more.`] : []),
      ...(timedOut ? [`Still loading after ${PREVIEW_LOAD_TIMEOUT_MS / 1000}s; the screenshot shows the page so far.`] : []),
      ...(this.log.errors ? [`Console: ${this.log.errors} error${this.log.errors === 1 ? "" : "s"} so far (read them with preview_console).`] : []),
    ], this.status !== undefined && this.status >= 400);
  }

  /** A result that ends with a screenshot of the page as it is now. */
  private async withShot(lines: string[], isError = false): Promise<ToolResult> {
    const win = this.win!;
    const css = await this.viewport();
    const size = screenshotSize(css.width, css.height);
    let image: Electron.NativeImage;
    try {
      const shot = await withTimeout(this.cdp<{ data: string }>("Page.captureScreenshot", { format: "png" }), 8000, "The screenshot");
      image = nativeImage.createFromBuffer(Buffer.from(shot.data, "base64"));
    } catch {
      image = await withTimeout(win.webContents.capturePage(), 8000, "The screenshot");
    }
    if (image.isEmpty()) return { text: [...lines, "The screenshot came back empty (the page has not painted yet). Try preview_screenshot again."].join("\n"), isError: true };
    const { bytes: _bytes, ...block } = encodeScreenshot(image, size.width, size.height);
    const text = [...lines, `Screenshot ${block.width}×${block.height} px of ${clipUrl(win.webContents.getURL())} (viewport ${css.width}×${css.height} CSS px). preview_input x/y are pixels of this image.`].join("\n");
    return { text, content: [{ type: "text", text }, block], ...(isError ? { isError } : {}) };
  }

  private async snapshot(): Promise<ToolResult> {
    const css = await this.viewport();
    const { scale } = screenshotSize(css.width, css.height);
    const reply = await this.evaluate(`(${collectSnapshot.toString()})(${JSON.stringify({ max: PREVIEW_SNAPSHOT_ELEMENTS, scale, textChars: 12_000 })})`, false, 5000);
    if (reply.error) return { text: `Could not read the page: ${reply.error}`, isError: true };
    const s = reply.value as ReturnType<typeof collectSnapshot>;
    const lines = [`URL: ${clipUrl(s.url)}`, `Title: ${s.title}`,
      `Viewport: ${s.viewport[0]}×${s.viewport[1]} CSS px, scrolled to ${s.scroll[0]},${s.scroll[1]} of a ${s.page[0]}×${s.page[1]} page`,
      ...(s.focused ? [`Focused element: ${s.focused}`] : []), "",
      `Interactive elements in view (${s.elements.length}${s.more ? `, ${s.more} more not listed` : ""}${s.offscreen ? `, ${s.offscreen} outside the viewport` : ""}); x,y are screenshot pixels:`,
      ...s.elements.map((e) => `- ${e.tag}${e.role ? `[role=${e.role}]` : ""}${e.disabled ? " (disabled)" : ""} ${JSON.stringify(e.label)} at ${e.x},${e.y}  selector: ${e.selector}`),
      "", `Visible text${s.textLength > s.text.length ? ` (first ${s.text.length} of ${s.textLength} characters)` : ""}:`, s.text || "(none)"];
    return { text: lines.join("\n") };
  }

  private async evalExpression(input: Record<string, unknown>): Promise<ToolResult> {
    const expression = String(input.expression ?? "");
    if (!expression.trim()) return { text: "Give an expression to evaluate.", isError: true };
    const reply = await this.evaluate(expression, input.await_promise !== false, PREVIEW_EVAL_TIMEOUT_MS);
    if (reply.error) return { text: reply.error, isError: true };
    if (reply.value === undefined) return { text: reply.type === "undefined" || !reply.type ? "undefined" : `(${reply.type}${reply.description ? `: ${reply.description}` : ""}; not JSON-serialisable)` };
    return { text: typeof reply.value === "string" ? reply.value : JSON.stringify(reply.value, null, 2) };
  }

  private async input(input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const actions = parseActions(input.actions);
    const win = this.win!, wc = win.webContents;
    const css = await this.viewport();
    const { scale } = screenshotSize(css.width, css.height);
    const errorsBefore = this.log.errors, urlBefore = wc.getURL();
    const done: string[] = [];
    const held = new Map<string, { key: KeyInfo; modifiers: number }>();
    let buttons = 0, last = { x: css.width / 2, y: css.height / 2 };

    const point = async (a: { x?: number; y?: number; selector?: string }) => {
      if (a.selector) {
        const reply = await this.evaluate(`(${locate.toString()})(${JSON.stringify(a.selector)})`, false, 5000);
        if (reply.error || reply.value === "invalid") throw new Error(`Invalid selector: ${a.selector}`);
        if (!Array.isArray(reply.value)) throw new Error(`No element matches the selector ${a.selector}. Read the page with preview_snapshot.`);
        return { x: Number(reply.value[0]), y: Number(reply.value[1]) };
      }
      return toPagePoint(a.x!, a.y!, scale);
    };
    const shown = (p: { x: number; y: number }) => `${Math.round(p.x * scale)},${Math.round(p.y * scale)}`;
    const mouse = (type: string, p: { x: number; y: number }, extra: Record<string, unknown> = {}) => {
      last = p;
      return this.cdp("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "none", buttons, ...extra });
    };
    const keyEvent = (type: "down" | "up", key: KeyInfo, modifiers: number) => {
      // A character only when no Control or Meta is held: with them it is a shortcut, not text.
      const text = type === "down" && key.text && !(modifiers & 6) ? (modifiers & 8 && /^[a-z]$/.test(key.text) ? key.text.toUpperCase() : key.text) : undefined;
      return this.cdp("Input.dispatchKeyEvent", { type: type === "up" ? "keyUp" : text ? "keyDown" : "rawKeyDown", key: text && text !== "\r" ? text : key.key, code: key.code,
        windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode, modifiers, ...(text ? { text, unmodifiedText: key.text } : {}) });
    };

    let failure: string | undefined;
    try {
      for (const a of actions) {
        if (signal?.aborted || !this.live()) { done.push("(stopped before the remaining actions)"); break; }
        switch (a.type) {
          case "click": {
            const p = await point(a);
            await mouse("mouseMoved", p);
            for (let n = 1; n <= a.count; n++) {
              await mouse("mousePressed", p, { button: a.button, buttons: buttons | BUTTON_BIT[a.button], clickCount: n });
              await mouse("mouseReleased", p, { button: a.button, clickCount: n });
            }
            done.push(`${a.count > 1 ? `click ×${a.count}` : "click"}${a.button === "left" ? "" : ` (${a.button})`} at ${shown(p)}${a.selector ? ` (${a.selector})` : ""}`);
            break;
          }
          case "move": { const p = await point(a); await mouse("mouseMoved", p); done.push(`move to ${shown(p)}`); break; }
          case "mouse_down": {
            const p = await point(a);
            await mouse("mouseMoved", p);
            buttons |= BUTTON_BIT[a.button];
            await mouse("mousePressed", p, { button: a.button, clickCount: 1 });
            done.push(`mouse down at ${shown(p)}`);
            break;
          }
          case "mouse_up": {
            const p = await point(a);
            await mouse("mouseMoved", p);
            buttons &= ~BUTTON_BIT[a.button];
            await mouse("mouseReleased", p, { button: a.button, clickCount: 1 });
            done.push(`mouse up at ${shown(p)}`);
            break;
          }
          case "scroll": {
            const p = a.selector || a.x !== undefined ? await point(a) : last;
            await mouse("mouseWheel", p, { deltaX: a.dx, deltaY: a.dy });
            done.push(`scroll ${a.dx},${a.dy} at ${shown(p)}`);
            break;
          }
          case "key": {
            await keyEvent("down", a.key, a.modifiers);
            held.set(a.key.key, a);
            await sleep(a.holdMs || 30, signal);
            await keyEvent("up", a.key, a.modifiers);
            held.delete(a.key.key);
            done.push(`key ${JSON.stringify(a.key.key)}${a.holdMs ? ` held ${a.holdMs} ms` : ""}`);
            break;
          }
          case "key_down": await keyEvent("down", a.key, a.modifiers); held.set(a.key.key, a); done.push(`key down ${JSON.stringify(a.key.key)}`); break;
          case "key_up": await keyEvent("up", a.key, a.modifiers); held.delete(a.key.key); done.push(`key up ${JSON.stringify(a.key.key)}`); break;
          case "type": await this.cdp("Input.insertText", { text: a.text }); done.push(`type ${a.text.length} character${a.text.length === 1 ? "" : "s"}`); break;
          case "wait": await sleep(a.ms, signal); done.push(`wait ${a.ms} ms`); break;
          case "reload": {
            const stopped = once(wc, "did-stop-loading").catch(() => {});
            wc.reload();
            await Promise.race([stopped, sleep(PREVIEW_LOAD_TIMEOUT_MS, signal)]);
            done.push("reload");
            break;
          }
        }
      }
    } catch (error) {
      failure = String((error as Error).message);
    } finally {
      // Nothing stays pressed after the call, whatever happened in it.
      if (this.live()) {
        for (const { key, modifiers } of held.values()) await keyEvent("up", key, modifiers).catch(() => {});
        for (const button of ["left", "right", "middle"] as const) {
          if (buttons & BUTTON_BIT[button]) { buttons &= ~BUTTON_BIT[button]; await mouse("mouseReleased", last, { button, clickCount: 1 }).catch(() => {}); }
        }
      }
    }
    if (!this.live()) return { text: "The preview window was closed during the input.", isError: true };
    await sleep(150);
    const lines = [done.length ? `Did: ${done.map((d, i) => `${i + 1}. ${d}`).join("; ")}` : "Did nothing.",
      ...(failure ? [`Stopped at action ${done.length + 1}: ${failure}`] : []),
      ...(wc.getURL() !== urlBefore ? [`The page is now ${clipUrl(wc.getURL())}`] : []),
      ...(this.log.errors > errorsBefore ? [`New console errors: ${this.log.errors - errorsBefore} (read them with preview_console).`] : [])];
    if (input.screenshot === false) return { text: lines.join("\n"), ...(failure ? { isError: true } : {}) };
    return this.withShot(lines, !!failure);
  }
}

/** All preview windows of the app. `testing`: windows that cannot be activated at all (the test convention). */
export class PreviewManager {
  private open = new Set<Preview>();
  readonly testing: boolean;
  constructor(options: { testing?: boolean } = {}) { this.testing = options.testing === true; }

  create: PreviewFactory = (options) => new Preview(this, options);

  reserve(preview: Preview) {
    if (!this.open.has(preview) && this.open.size >= PREVIEW_MAX_WINDOWS) {
      throw new Error(`${PREVIEW_MAX_WINDOWS} preview windows are already open in other conversations. Close one first (preview_close there, or close its window).`);
    }
    this.open.add(preview);
  }
  release(preview: Preview) { this.open.delete(preview); }
  closeAll() { for (const preview of [...this.open]) preview.close(); }
}
