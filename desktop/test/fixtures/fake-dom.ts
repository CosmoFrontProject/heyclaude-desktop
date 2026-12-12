// Just enough DOM for react-dom/client in Node, so renderer tests can count re-renders and dispatch events
// (issue #19). No layout: scroll sizes are plain properties a test sets itself. Not a browser; do not test CSS here.

type Listener = (event: FakeEvent) => void;

export class FakeEvent {
  target: FakeNode | null = null;
  currentTarget: FakeNode | null = null;
  defaultPrevented = false;
  propagationStopped = false;
  eventPhase = 0;
  timeStamp = Date.now();
  isTrusted = true;
  [key: string]: unknown;
  constructor(readonly type: string, init: Record<string, unknown> = {}) { Object.assign(this, { bubbles: true, cancelable: true }, init); }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.propagationStopped = true; }
  stopImmediatePropagation() { this.propagationStopped = true; }
}

class Listeners {
  private map = new Map<string, Array<{ fn: Listener; capture: boolean }>>();
  add(type: string, fn: Listener, options?: boolean | { capture?: boolean }) {
    const capture = typeof options === "boolean" ? options : !!options?.capture;
    const list = this.map.get(type) ?? [];
    if (!list.some((l) => l.fn === fn && l.capture === capture)) list.push({ fn, capture });
    this.map.set(type, list);
  }
  remove(type: string, fn: Listener, options?: boolean | { capture?: boolean }) {
    const capture = typeof options === "boolean" ? options : !!options?.capture;
    this.map.set(type, (this.map.get(type) ?? []).filter((l) => l.fn !== fn || l.capture !== capture));
  }
  call(event: FakeEvent, node: FakeNode, capture: boolean) {
    for (const l of [...(this.map.get(event.type) ?? [])]) if (l.capture === capture) { event.currentTarget = node; l.fn.call(node, event); }
  }
}

export class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  listeners = new Listeners();
  [key: string]: any;
  constructor(readonly nodeType: number, readonly nodeName: string, public ownerDocument: FakeDocument | null) {}
  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): FakeNode | null { return this.childNodes.at(-1) ?? null; }
  get parentElement(): FakeNode | null { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get nextSibling(): FakeNode | null { const s = this.parentNode?.childNodes; return s ? s[s.indexOf(this) + 1] ?? null : null; }
  get previousSibling(): FakeNode | null { const s = this.parentNode?.childNodes; return s ? s[s.indexOf(this) - 1] ?? null : null; }
  appendChild(child: FakeNode) { child.parentNode?.removeChild(child); child.parentNode = this; this.childNodes.push(child); return child; }
  insertBefore(child: FakeNode, before: FakeNode | null) {
    if (!before) return this.appendChild(child);
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(this.childNodes.indexOf(before), 0, child);
    return child;
  }
  removeChild(child: FakeNode) { const i = this.childNodes.indexOf(child); if (i >= 0) this.childNodes.splice(i, 1); child.parentNode = null; return child; }
  contains(node: FakeNode | null): boolean { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; }
  get textContent(): string { return this.nodeType === 3 || this.nodeType === 8 ? this.data : this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(value: string) {
    if (this.nodeType === 3 || this.nodeType === 8) { this.data = value; return; }
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = value ? [this.ownerDocument!.createTextNode(value)] : [];
    for (const c of this.childNodes) c.parentNode = this;
  }
  get nodeValue(): string | null { return this.nodeType === 3 || this.nodeType === 8 ? this.data : null; }
  set nodeValue(value: string | null) { this.data = value ?? ""; }
  addEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }) { this.listeners.add(type, fn, options); }
  removeEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }) { this.listeners.remove(type, fn, options); }
  dispatchEvent(event: FakeEvent) {
    event.target ??= this;
    const path: FakeNode[] = [];
    for (let n: FakeNode | null = this; n; n = n.parentNode ?? (n.nodeType === 9 ? null : null)) path.push(n);
    for (let i = path.length - 1; i >= 0 && !event.propagationStopped; i--) path[i].listeners.call(event, path[i], true);
    if (event.bubbles) for (const n of path) { if (event.propagationStopped) break; n.listeners.call(event, n, false); }
    else path[0].listeners.call(event, path[0], false);
    return !event.defaultPrevented;
  }
}

class Style {
  [key: string]: any;
  setProperty(name: string, value: string) { this[name] = value; }
  removeProperty(name: string) { delete this[name]; }
  getPropertyValue(name: string) { return this[name] ?? ""; }
}

export class FakeElement extends FakeNode {
  get options() { return this.querySelectorAll("option"); }
  attributes = new Map<string, string>();
  style = new Style();
  namespaceURI = "http://www.w3.org/1999/xhtml";
  scrollLeft = 0;
  scrollHeight = 0;
  clientHeight = 0;
  private top = 0;
  /** Clamped like a browser's: 0 … scrollHeight − clientHeight. */
  get scrollTop() { return this.top; }
  set scrollTop(value: number) { this.top = Math.max(0, Math.min(value, Math.max(0, this.scrollHeight - this.clientHeight))); }
  constructor(tag: string, doc: FakeDocument) { super(1, tag.toUpperCase(), doc); }
  get tagName() { return this.nodeName; }
  get localName() { return this.nodeName.toLowerCase(); }
  setAttribute(name: string, value: unknown) { this.attributes.set(name, String(value)); }
  setAttributeNS(_ns: string | null, name: string, value: unknown) { this.setAttribute(name, value); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  hasAttribute(name: string) { return this.attributes.has(name); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  removeAttributeNS(_ns: string | null, name: string) { this.attributes.delete(name); }
  get firstElementChild(): FakeElement | null { return (this.childNodes.find((c) => c.nodeType === 1) as FakeElement) ?? null; }
  focus() { this.ownerDocument!.activeElement = this; }
  blur() { if (this.ownerDocument!.activeElement === this) this.ownerDocument!.activeElement = this.ownerDocument!.body; }
  scrollTo(options: { top?: number }) { if (options?.top !== undefined) this.scrollTop = options.top; }
  getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }; }
  setSelectionRange() {}
  /** Elements matching a `[attr="value"]`, `.class` or `tag` selector (one simple selector), in document order. */
  querySelectorAll(selector: string): FakeElement[] {
    const attr = /^\[([\w-]+)="([^"]*)"\]$/.exec(selector);
    const match = (e: FakeElement) => attr ? e.getAttribute(attr[1]) === attr[2]
      : selector.startsWith(".") ? (e.getAttribute("class") ?? "").split(/\s+/).includes(selector.slice(1))
        : e.localName === selector.toLowerCase();
    const found: FakeElement[] = [];
    const walk = (n: FakeNode) => { for (const c of n.childNodes) if (c.nodeType === 1) { if (match(c as FakeElement)) found.push(c as FakeElement); walk(c); } };
    walk(this);
    return found;
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}

export class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;
  /** Standards mode, like the app's page (KaTeX warns on the console in quirks mode). */
  compatMode = "CSS1Compat";
  defaultView: any;
  constructor() {
    super(9, "#document", null);
    this.ownerDocument = null;
    this.documentElement = this.createElement("html");
    this.body = this.createElement("body");
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
    // react-dom feature-detects events with `"on" + name in document`.
    for (const name of ["input", "change", "keydown", "keyup", "click", "scroll", "wheel", "focus", "blur", "select", "touchstart", "touchmove"]) this[`on${name}`] = null;
  }
  createElement(tag: string) { return new FakeElement(tag, this); }
  createElementNS(ns: string, tag: string) { const e = new FakeElement(tag, this); e.namespaceURI = ns; return e; }
  createTextNode(text: string) { const n = new FakeNode(3, "#text", this); n.data = text; return n; }
  createComment(text: string) { const n = new FakeNode(8, "#comment", this); n.data = text; return n; }
  querySelector(selector: string) { return this.documentElement.querySelector(selector); }
  querySelectorAll(selector: string) { return this.documentElement.querySelectorAll(selector); }
}

/** Install the fake DOM as globals (window, document, ...); returns the document and a way to fire ResizeObservers. */
export function installFakeDom(api: Record<string, unknown>) {
  const document = new FakeDocument();
  const observers = new Set<{ callback: () => void }>();
  class ResizeObserver { constructor(readonly callback: () => void) {} observe() { observers.add(this); } unobserve() {} disconnect() { observers.delete(this); } }
  class HTMLIFrameElement {}
  const window: any = {
    heyclaude: api, document, HTMLIFrameElement, ResizeObserver, navigator: { clipboard: { writeText: async () => {} } },
    addEventListener() {}, removeEventListener() {}, getComputedStyle: () => new Style(), event: undefined,
    requestAnimationFrame: (fn: () => void) => setTimeout(fn, 0), cancelAnimationFrame: (t: NodeJS.Timeout) => clearTimeout(t),
  };
  window.window = window;
  document.defaultView = window;
  for (const [key, value] of Object.entries({ window, document, HTMLIFrameElement, ResizeObserver, requestAnimationFrame: window.requestAnimationFrame, cancelAnimationFrame: window.cancelAnimationFrame }))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  return { document, resize: () => { for (const o of [...observers]) o.callback(); } };
}
