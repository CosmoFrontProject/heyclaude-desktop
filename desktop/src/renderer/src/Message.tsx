import { Children, createContext, isValidElement, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { TerminalRunner } from "./terminal-visibility";
import { SHELL_LANGUAGES } from "../../shared/terminal-command";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { renderStats } from "./renderStats";
import { mayHaveMath, useMath } from "./math-loader";
import { Diagrams, FIT_SCALE, diagramSvg, diagramWidth, fenceClosed, nextDiagramId, useColorScheme, type DiagramResult } from "./diagram";
import { linkConfirmText, linkNeedsConfirm, messageTime } from "./presentation";
import type { ImageMeta } from "../../shared/types";

import { Icon } from "./Icon";

const LANGUAGES: Record<string, string> = { js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript", tsx: "typescript", py: "python", sh: "bash", zsh: "bash", shell: "bash", yml: "yaml", html: "xml", htm: "xml", svg: "xml", md: "markdown" };
export const languageForPath = (path: string) => {
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "text";
  return LANGUAGES[extension] ?? extension;
};

function CopyButton({ text, onError, className = "copy-button" }: { text: string; onError?: (error: unknown) => void; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => { if (copied) { const timer = setTimeout(() => setCopied(false), 1800); return () => clearTimeout(timer); } }, [copied]);
  return <button className={className} title="复制" aria-label="复制" onClick={() => {
    void navigator.clipboard.writeText(text).then(() => setCopied(true)).catch((error) => onError?.(error));
  }}>{copied ? "已复制" : <Icon name="copy" size={13} />}</button>;
}

/**
 * "在终端运行": types a shell code block into the conversation's terminal and leaves it at the prompt. No autofocus,
 * no shortcut: only a click, after the user has read the block (the same rule as approval buttons).
 */
function RunInTerminal({ code }: { code: string }) {
  const run = useContext(TerminalRunner);
  const [problem, setProblem] = useState<string>();
  if (!run) return null;
  return <>
    <button className="copy-button run-in-terminal" data-testid="run-in-terminal" title="填进终端（不会自动执行，确认后按回车）"
      onClick={() => { setProblem(undefined); void run(code).catch((error: unknown) => setProblem(String((error as Error)?.message ?? error))); }}>
      <Icon name="terminal" size={13} />在终端运行</button>
    {problem && <div className="run-in-terminal-problem" role="status" data-testid="run-in-terminal-problem">{problem}</div>}
  </>;
}

export function CodeBlock({ code, language = "text", lineNumbers = false, tools, note }: { code: string; language?: string; lineNumbers?: boolean;
  /** More controls in the toolbar, before 复制; a quiet line under the toolbar. */
  tools?: ReactNode; note?: ReactNode }) {
  const [markup, setMarkup] = useState<{ code: string; language: string; html: string }>();
  const normalized = LANGUAGES[language.toLowerCase()] ?? language.toLowerCase();
  useEffect(() => {
    let current = true;
    if (normalized !== "text" && normalized !== "plaintext") {
      void import("./highlight").then(({ highlight }) => {
        const html = highlight(code, normalized);
        if (current && html !== undefined) setMarkup({ code, language: normalized, html });
      }).catch(() => { /* Plain text remains readable if the optional highlighter cannot load. */ });
    }
    return () => { current = false; };
  }, [code, normalized]);
  const html = markup?.code === code && markup.language === normalized ? markup.html : undefined;
  return <div className={`code-block ${lineNumbers ? "numbered" : ""}`}>
    <div className="code-toolbar"><span>{language || "text"}</span>{!lineNumbers && SHELL_LANGUAGES.has(language.toLowerCase()) && <RunInTerminal code={code} />}{tools}<CopyButton text={code} /></div>
    {note}
    <pre className="code-scroll">{lineNumbers && <span className="line-numbers" aria-hidden="true">{code.split("\n").map((_, i) => i + 1).join("\n")}</span>}
      {html === undefined ? <code>{code}</code> : <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />}
    </pre>
  </div>;
}

/** While a reply is arriving, a finished diagram block is drawn once its text has stood still this long. */
const DIAGRAM_DELAY_MS = 200;
const DIAGRAM_NOTES: Partial<Record<Extract<DiagramResult, { ok: false }>["reason"], string>> = { syntax: "图表画不出来，显示源码", size: "图表太长，只显示源码" };

/**
 * A ```mermaid block. The source is shown as an ordinary code block until the diagram is drawn, while the block is
 * still being written (`settled` false), and when mermaid refuses it; never an error picture. Drawn results are kept
 * per source text (diagram.ts), so a row that renders again does not draw again. Links inside a diagram do nothing.
 */
export const MermaidBlock = memo(function MermaidBlock({ code, settled = true, delay = 0 }: { code: string; settled?: boolean;
  /** Wait this long after the last change before drawing (while the reply is still arriving). */
  delay?: number }) {
  renderStats.diagrams++;
  const diagrams = useContext(Diagrams);
  const scheme = useColorScheme();
  const [view, setView] = useState<"diagram" | "source">("diagram");
  const [, redraw] = useState(0);
  const [id] = useState(nextDiagramId);
  const drawn = settled ? diagrams.peek(code, scheme) : undefined;
  // On a change of appearance the previous picture stays until the new one is ready.
  const last = useRef<{ code: string; result: DiagramResult }>(undefined);
  if (drawn) last.current = { code, result: drawn };
  const result = drawn ?? (settled && last.current?.code === code ? last.current.result : undefined);
  useEffect(() => {
    if (!settled) return;
    // Drawn for another copy of the same text since this one rendered: show it.
    const ready = diagrams.peek(code, scheme);
    if (ready) { if (ready !== drawn) redraw((n) => n + 1); return; }
    let current = true;
    const timer = setTimeout(() => { void diagrams.render(code, scheme).then(() => { if (current) redraw((n) => n + 1); }); }, delay);
    return () => { current = false; clearTimeout(timer); };
  }, [diagrams, code, scheme, settled, delay]);
  const svg = useMemo(() => result?.ok ? diagramSvg(result.svg, id) : undefined, [result, id]);
  const modes = svg !== undefined && <span className="file-modes block-modes" role="group" aria-label="显示方式">
    <button data-testid="diagram-mode-source" aria-pressed={view === "source"} onClick={() => setView("source")}>源码</button>
    <button data-testid="diagram-mode-diagram" aria-pressed={view === "diagram"} onClick={() => setView("diagram")}>图表</button></span>;
  const problem = result && !result.ok ? DIAGRAM_NOTES[result.reason] : undefined;
  if (svg === undefined || view === "source") return <CodeBlock code={code} language="mermaid" tools={modes}
    note={problem && <div className="code-note" role="status" data-testid="diagram-problem" title={result && !result.ok ? result.message : undefined}>{problem}</div>} />;
  const inert = (event: { target: EventTarget; preventDefault(): void }) => { if ((event.target as Element).closest?.("a")) event.preventDefault(); };
  const width = diagramWidth(svg);
  return <div className="code-block diagram-block">
    <div className="code-toolbar"><span>mermaid</span>{modes}<CopyButton text={code} /></div>
    <div className={`diagram-scroll${width ? " fit" : ""}`} data-testid="diagram" onClickCapture={inert} onAuxClickCapture={inert}
      style={width ? { ["--diagram-width" as string]: `${width}px`, ["--diagram-min" as string]: `${Math.round(width * FIT_SCALE)}px` } : undefined}
      dangerouslySetInnerHTML={{ __html: svg }} />
  </div>;
});

/** `files` is the workspace inventory; pass a Set when calling per word (issue #19: up to 5,000 paths). */
export function resolveInlineFile(raw: string, files: ReadonlySet<string> | readonly string[], workspace?: string): string | undefined {
  let candidate = raw.replace(/:(\d+)(?::\d+)?$/, "").replace(/#L\d+(?:-L\d+)?$/, "");
  if (workspace && /^[A-Za-z]:/.test(workspace)) { candidate = candidate.replaceAll("\\", "/"); workspace = workspace.replaceAll("\\", "/"); }
  if (workspace && candidate.startsWith(workspace.replace(/\/$/, "") + "/")) candidate = candidate.slice(workspace.replace(/\/$/, "").length + 1);
  candidate = candidate.replace(/^\.\//, "");
  return (files instanceof Set ? files.has(candidate) : (files as readonly string[]).includes(candidate)) ? candidate : undefined;
}

/** Issue #20: the line a path link points at (`path:12`, `path:12:3`, `path#L12`, `path#L12-L20`), if any. */
export function inlineFileLine(raw: string): number | undefined {
  const match = raw.match(/:(\d+)(?::\d+)?$/) ?? raw.match(/#L(\d+)(?:-L\d+)?$/);
  const line = match ? Number(match[1]) : NaN;
  return Number.isInteger(line) && line > 0 ? line : undefined;
}

/** What a file link hands up: open it in the side pane, or (right click) the menu with editor / Finder / copy. */
export type OpenFile = (path: string, line?: number) => void;
const imageType = (mimeType: string) => mimeType.replace(/^image\//, "").toUpperCase();
export type FileMenu = (target: { path: string; line?: number; x: number; y: number }) => void;

/** The reply a code block belongs to: its whole text, and whether it is still arriving. */
const Reply = createContext<{ text: string; streaming: boolean }>({ text: "", streaming: false });

/** A fenced block: a diagram for ```mermaid, a code block otherwise. */
function Fenced({ children, node }: { children?: ReactNode; node?: { position?: { start: { offset?: number }; end: { offset?: number } } } }) {
  const { text, streaming } = useContext(Reply);
  const child = Children.toArray(children)[0];
  if (!isValidElement<{ className?: string; children?: ReactNode }>(child)) return <pre>{children}</pre>;
  const code = String(child.props.children ?? "").replace(/\n$/, "");
  const language = child.props.className?.replace(/^language-/, "") ?? "text";
  if (language.toLowerCase() === "mermaid") {
    // While the reply is arriving, a block without its closing fence is still being written: keep it as code.
    const from = node?.position?.start.offset, to = node?.position?.end.offset;
    const settled = !streaming || (from !== undefined && to !== undefined && fenceClosed(text.slice(from, to)));
    return <MermaidBlock code={code} settled={settled} delay={streaming ? DIAGRAM_DELAY_MS : 0} />;
  }
  return <CodeBlock code={code} language={language} />;
}

export const LinkPolicy = createContext<{
  href(address: string): string | undefined;
  activate(address: string): void;
} | undefined>(undefined);

// 保留静态导出的链接格式，真实窗口中的链接显式声明两项保护。
const mountedLink = (node: HTMLAnchorElement | null) => { node?.setAttribute("rel", "noopener noreferrer"); };

const NO_FILES: readonly string[] = [];
const PLAIN = [remarkGfm];

// Raw HTML is disabled. Only paths present in the confined workspace inventory become file links.
export const Message = memo(function Message({ text, role = "assistant", files = NO_FILES, workspace, onOpenFile, onFileMenu, onError, at, images, imagesUnsent, actions, tools = true, streaming = false, plain = false }: {
  text: string; role?: "user" | "assistant"; files?: ReadonlySet<string> | readonly string[]; workspace?: string; onOpenFile?: OpenFile; onFileMenu?: FileMenu;
  onError?: (error: unknown) => void; at?: number;
  /** Issue #21: images sent with a user message, as kept on this computer (type and size only). */
  images?: ImageMeta[]; imagesUnsent?: boolean;
  /** Issue #21: more buttons next to the time and 复制 (编辑重发 / 从这里分叉). */
  actions?: ReactNode;
  /** The time and 复制 row (assistant text: only the last reply of a finished turn shows it, as in Claude). */
  tools?: boolean;
  /** The reply is still arriving: its last block may be half written. */
  streaming?: boolean;
  /** Text taken from a document (the Office file preview): addresses in it stay text, no link, image or formula is drawn. */
  plain?: boolean;
}) {
  const policy = useContext(LinkPolicy);
  renderStats.messages++;
  // `$$…$$` and ```math: the math plugins (and KaTeX) are loaded for texts that can hold a formula, and only then.
  const math = useMath(role === "assistant" && !plain && mayHaveMath(text));
  const reply = useMemo(() => ({ text, streaming }), [text, streaming]);
  // The same component functions from one render to the next: a piece of text arriving must not unmount every
  // paragraph and code block of the reply and build them again (a drawn diagram, a highlighted block, 已复制).
  const { link, inline, components } = useMemo(() => {
    const known = files instanceof Set ? files.size : (files as readonly string[]).length;
    // One link: click opens the side pane at the line; right click opens the file menu. Neither approves anything.
    const link = (key: number | undefined, file: string, raw: string, label: ReactNode, className = "file-link") => {
      const line = inlineFileLine(raw);
      return <button key={key} className={className} data-line={line} title={line ? `${file} 第 ${line} 行` : undefined}
        onClick={() => onOpenFile!(file, line)}
        onContextMenu={onFileMenu ? (e) => { e.preventDefault(); onFileMenu({ path: file, line, x: e.clientX, y: e.clientY }); } : undefined}>{label}</button>;
    };
    function inline(children: ReactNode): ReactNode {
      return Children.map(children, (child) => {
        if (typeof child !== "string" || !onOpenFile || !known) return child;
        return child.split(/([^\s`<>()\[\]{}"'，。；：！？、]+)/u).map((part, i) => {
          const token = resolveInlineFile(part, files, workspace) ? part : part.replace(/[.,;:!?]+$/, "");
          const file = resolveInlineFile(token, files, workspace);
          return file ? <span key={i}>{link(undefined, file, token, token)}{part.slice(token.length)}</span> : part;
        });
      });
    }
    const components: Components = {
      ...(plain ? { img: () => null } : {}),
      a: ({ href, children }) => {
        if (plain) return <>{children}</>;
        let raw = href ?? "";
        try { raw = decodeURIComponent(raw); } catch { /* Keep malformed links as inert text. */ }
        const file = resolveInlineFile(raw, files, workspace);
        if (file && onOpenFile) return link(undefined, file, raw, children);
        if (policy) {
          if (!href || !/^https?:/i.test(href)) return <>{children}</>;
          // 可复制的地址不放进 href，长按菜单也不能绕过手机策略。
          return <a href={policy.href(href)} role="link" tabIndex={0} target="_blank" rel="noopener noreferrer" title={href}
            onClick={event => { event.preventDefault(); policy.activate(href); }}
            onKeyDown={event => { if (!policy.href(href) && event.key === "Enter") policy.activate(href); }}>{children}</a>;
        }
        // Issue #72 C: the full address is on hover, and asked about before opening when the text says something else.
        const text = Children.toArray(children).map((child) => typeof child === "string" || typeof child === "number" ? String(child) : "").join("");
        const confirm = !!href && linkNeedsConfirm(href, text);
        return <a ref={mountedLink} href={href} title={href} target="_blank" rel="noreferrer" data-confirm={confirm ? "true" : undefined}
          onClick={confirm ? (event) => { event.preventDefault(); if (window.confirm(linkConfirmText(href!))) window.open(href, "_blank", "noreferrer"); } : undefined}>{children}</a>;
      },
      p: ({ children }) => <p>{inline(children)}</p>,
      strong: ({ children }) => <strong>{inline(children)}</strong>,
      em: ({ children }) => <em>{inline(children)}</em>,
      td: ({ children }) => <td>{inline(children)}</td>,
      li: ({ children, ...props }) => <li className={props.className}>{inline(children)}</li>,
      code: ({ children, className }) => {
        const content = String(children ?? "");
        const file = !className && !content.includes("\n") && resolveInlineFile(content, files, workspace);
        return file && onOpenFile ? link(undefined, file, content, content, "file-link inline-code") : <code className={className}>{children}</code>;
      },
      pre: Fenced,
    };
    return { link, inline, components };
  }, [files, workspace, onOpenFile, onFileMenu, plain, policy]);
  const time = messageTime(at);
  const stamp = time && <time className="message-time" data-testid="message-time" title={time.title}>{time.text}</time>;
  if (role === "user") return <div className="user-msg message-shell"><div className="bubble">{text.split(/(`[^`\n]+`)/).map((part, i) => {
    const file = part.startsWith("`") && part.endsWith("`") && resolveInlineFile(part.slice(1, -1), files, workspace);
    return file && onOpenFile ? link(i, file, part.slice(1, -1), part.slice(1, -1), "file-link inline-code") : <span key={i}>{inline(part)}</span>;
  })}{!!images?.length && <div className="user-images" data-testid="user-images">{images.map((image, i) =>
    <span key={i} className={`image-chip${imagesUnsent ? " unsent" : ""}`} title={imagesUnsent ? "这张图片没有发送：服务器不支持" : "只保存了图片的类型和尺寸"}>
      图片{image.width && image.height ? ` ${image.width}×${image.height}` : ""}<span>{imageType(image.mimeType)}{imagesUnsent ? " · 没有发送" : ""}</span>
    </span>)}</div>}</div><div className="message-tools">{stamp}{actions}{text && <CopyButton text={text} onError={onError} className="message-copy" />}</div></div>;
  return <div className="assistant-msg message-shell">
    <Reply.Provider value={reply}>
      <Markdown remarkPlugins={math ? [remarkGfm, ...math.remarkMathPlugins] : PLAIN} rehypePlugins={math?.rehypeMathPlugins} components={components}>{text}</Markdown>
    </Reply.Provider>
    {tools && <div className="message-tools">{stamp}<CopyButton text={text} onError={onError} className="message-copy" /></div>}
  </div>;
});
