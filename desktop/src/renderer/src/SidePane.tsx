import { useEffect, useMemo, useRef, useState } from "react";
import type { DocumentPreview, FileChange, FilePreview, SessionView } from "../../shared/types";
import { CodeBlock, languageForPath, Message } from "./Message";
import { CsvTable, JsonTree, documentNote, formatForPath, hasSource, viaExtraction, viaProtocol } from "./FilePreviews";
import { Background } from "./Background";
import { Diff, DiffCount } from "./ToolCard";
import { fuzzyFiles, recentFiles } from "./presentation";
import { highlights, lineRange, scrollRangeIntoView } from "./find";
import { undoChange } from "./undo";

const api = window.heyclaude;
export type PaneTab = "changes" | "files" | "background";

export function SidePane({ tab, onTab, onClose, view, changes, files, filePath, fileLine, onFile, revision, onError }: {
  tab: PaneTab; onTab: (tab: PaneTab) => void; onClose: () => void; view: SessionView;
  changes: FileChange[]; files: string[]; filePath: string | null; fileLine?: number; onFile: (p: string) => void; revision: string; onError: (e: unknown) => void;
}) {
  const [width, setWidth] = useState(390);
  return <aside className="side-pane" style={{ width }} aria-label="会话详情" data-testid="side-pane">
    <div className="pane-resizer" role="separator" aria-label="调整侧边面板宽度" aria-orientation="vertical" tabIndex={0} aria-valuemin={280} aria-valuemax={700} aria-valuenow={width}
      onKeyDown={(e) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); setWidth((w) => Math.max(280, Math.min(700, w + (e.key === "ArrowLeft" ? 20 : -20)))); } }}
      onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); }}
      onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setWidth(Math.max(280, Math.min(700, window.innerWidth - e.clientX))); }}
      onPointerUp={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId); }} />
    <div className="pane-header"><div className="pane-tabs" role="tablist" aria-label="会话面板">
      {([["changes", "改动"], ["files", "文件"], ["background", "后台"]] as const).filter(([id]) => !view.archive || id === "background").map(([id, label]) => <button key={id} role="tab" data-testid={`side-pane-tab-${id}`} aria-selected={tab === id} aria-controls={`pane-${id}`} onClick={() => onTab(id)}>{label}{id === "changes" && changes.length > 0 && <span>{changes.length}</span>}</button>)}
    </div><button className="pane-close" title="关闭侧边面板" aria-label="关闭侧边面板" onClick={onClose}>×</button></div>
    <div className="pane-body" id={`pane-${tab}`} role="tabpanel">
      {tab === "changes" && <><p className="change-scope">文件编辑的累计改动；命令产生的改动未收录。</p><Changes changes={changes} sessionId={view.meta!.id} live={view.live} onFile={onFile} onError={onError} /></>}
      {tab === "files" && <Files view={view} files={files} filePath={filePath} line={fileLine} onFile={onFile} revision={revision} />}
      {tab === "background" && <Background key={view.meta!.id} view={view} onError={onError} />}
    </div>
  </aside>;
}

function Changes({ changes, sessionId, live, onFile, onError }: { changes: FileChange[]; sessionId: string; live: boolean; onFile: (p: string) => void; onError: (e: unknown) => void }) {
  const [pending, setPending] = useState<string | null>(null);
  if (!changes.length) return <div className="pane-empty">还没有文件改动</div>;
  return <div className="changes-list">{changes.map((change) => {
    return <details className="change-file" key={change.path} open={changes.length === 1 ? true : undefined}>
      <summary><span title={change.path}>{change.path}</span><DiffCount diff={change.diff} /></summary>
      <div className="change-actions"><button className="link" onClick={() => onFile(change.absolutePath)}>查看文件</button>{live && change.undoId && <button className="link" disabled={pending !== null} onClick={async () => {
        setPending(change.path);
        try { await undoChange(change.undoId!, sessionId); } catch (e) { onError(e); } finally { setPending(null); }
      }}>↶ 撤销</button>}</div>
      <Diff text={change.diff} />
    </details>;
  })}</div>;
}

function Files({ view, files, filePath, line, onFile, revision }: { view: SessionView; files: string[]; filePath: string | null; line?: number; onFile: (p: string) => void; revision: string }) {
  const sessionId = view.meta!.id;
  const workspace = view.aux?.worktree?.path ?? view.meta!.workspace;
  const [query, setQuery] = useState("");
  const listed = useMemo(() => {
    if (!filePath && !query) {
      const recent = recentFiles(view.items, files, workspace);
      if (recent.length) return recent;
    }
    return !filePath || query ? fuzzyFiles(files, query, 60) : [];
  }, [view.items, files, workspace, filePath, query]);
  // What was read, with the path it was read for: right after switching files the old content is never drawn with the
  // new file's format (a Markdown file shown as a CSV table) before the new content arrives.
  const [loaded, setFile] = useState<{ for: string; file: { path: string; content: string; truncated: boolean } } | null>(null);
  const [loadedPreview, setPreview] = useState<{ for: string; preview: FilePreview } | null>(null);
  const file = loaded && loaded.for === filePath ? loaded.file : null;
  const preview = loadedPreview && loadedPreview.for === filePath ? loadedPreview.preview : null;
  const [loadedDocument, setDocument] = useState<{ for: string; document: DocumentPreview } | null>(null);
  const extracted = loadedDocument && loadedDocument.for === filePath ? loadedDocument.document : null;
  const [error, setError] = useState("");
  const format = filePath ? formatForPath(filePath) : "text";
  // Rendered view first; the source for a link to a line (it marks that line), or when the user asks for it.
  const [mode, setMode] = useState<"preview" | "source">("preview");
  useEffect(() => { setMode(line ? "source" : "preview"); }, [filePath, line]);
  const showSource = format === "text" || (hasSource(format) && mode === "source");
  const needsText = !!filePath && (showSource || format === "markdown" || format === "csv" || format === "tsv" || format === "json");
  const needsPreview = !!filePath && viaProtocol(format) && !showSource;
  const needsDocument = !!filePath && viaExtraction(format);
  const root = useRef<HTMLDivElement>(null);
  // Issue #20: a link with a line number scrolls the read-only view to that line and marks it.
  useEffect(() => {
    const pane = root.current;
    if (!file || !line || !pane || !showSource) return;
    const api = highlights();
    let scrolled = false;
    // Syntax highlighting arrives later and replaces the code's text nodes: mark the line again when it does.
    const mark = () => {
      const code = pane.querySelector(".code-scroll code");
      const range = code && lineRange(code, line);
      if (!range) return;
      api?.registry.set("heyclaude-line", api.make([range]));
      const container = pane.closest<HTMLElement>(".pane-body");
      if (container && !scrolled) { scrollRangeIntoView(range, container); scrolled = true; }
    };
    mark();
    const observer = typeof MutationObserver === "function" ? new MutationObserver(mark) : undefined;
    const scroll = pane.querySelector(".code-scroll");
    if (observer && scroll) observer.observe(scroll, { childList: true, subtree: true });
    return () => { observer?.disconnect(); api?.registry.delete("heyclaude-line"); };
  }, [file, line, showSource]);
  useEffect(() => {
    let active = true;
    setFile(null); setError("");
    if (needsText) void api.readWorkspaceFile(sessionId, filePath!).then((r) => { if (active) setFile({ for: filePath!, file: r }); }, (e) => { if (active) setError(String(e.message ?? e)); });
    return () => { active = false; };
  }, [sessionId, filePath, revision, needsText]);
  useEffect(() => {
    let active = true;
    setPreview(null);
    if (needsPreview) { setError(""); void api.previewWorkspaceFile(sessionId, filePath!).then((r) => { if (active) setPreview({ for: filePath!, preview: r }); }, (e) => { if (active) setError(String(e.message ?? e)); }); }
    return () => { active = false; };
  }, [sessionId, filePath, revision, needsPreview]);
  useEffect(() => {
    let active = true;
    setDocument(null);
    if (needsDocument) { setError(""); void api.previewWorkspaceDocument(sessionId, filePath!).then((r) => { if (active) setDocument({ for: filePath!, document: r }); }, (e) => { if (active) setError(String(e.message ?? e)); }); }
    return () => { active = false; };
  }, [sessionId, filePath, revision, needsDocument]);
  const body = (() => {
    if (error) return <div className="error-msg">{error}</div>;
    if (showSource) return file ? <>{file.truncated && <div className="file-truncated">文件较大，仅显示开头内容</div>}<CodeBlock code={file.content} language={languageForPath(file.path)} lineNumbers /></> : <div className="pane-empty">正在读取…</div>;
    if (viaProtocol(format)) {
      if (!preview) return <div className="pane-empty">正在读取…</div>;
      if (preview.kind === "image") return <div className="file-preview-image" data-testid="image-preview"><img src={preview.url} alt={preview.path} /><div className="file-preview-meta">{sizeText(preview.size)}</div></div>;
      if (preview.kind === "pdf") return <iframe className="file-preview-frame" data-testid="pdf-preview" src={preview.url} title={preview.path} />;
      // No allow-* flags: no script, form, popup or navigation of the app; the response's CSP blocks every request too.
      return <><div className="file-preview-note">网页预览不运行脚本，也不加载网络或其他文件</div>
        <iframe className="file-preview-frame" data-testid="html-preview" sandbox="" referrerPolicy="no-referrer" src={preview.url} title={preview.path} /></>;
    }
    if (viaExtraction(format)) {
      if (!extracted) return <div className="pane-empty">正在读取…</div>;
      // Text taken out of the file by the main process, escaped there: it is shown as text, tables and headings only.
      return <div className="file-preview-markdown file-preview-document" data-testid="document-preview"><div className="file-preview-note">{documentNote(extracted)}</div>
        {extracted.truncated && <div className="file-truncated">内容较多，仅显示开头</div>}
        {extracted.content ? <Message text={extracted.content} tools={false} plain /> : <div className="pane-empty">文件里没有文字</div>}</div>;
    }
    if (!file) return <div className="pane-empty">正在读取…</div>;
    if (format === "markdown") return <div className="file-preview-markdown" data-testid="markdown-preview">{file.truncated && <div className="file-truncated">文件较大，仅显示开头内容</div>}<Message text={file.content} tools={false} files={files} onOpenFile={onFile} /></div>;
    if (format === "csv" || format === "tsv") return <CsvTable text={file.content} delimiter={format === "tsv" ? "\t" : ","} truncated={file.truncated} />;
    return <JsonTree text={file.content} truncated={file.truncated} />;
  })();
  return <div className="files-pane" ref={root} data-line={line}>
    <input className="file-search" aria-label="查找工作区文件" placeholder="查找文件…" value={query} onChange={(e) => setQuery(e.target.value)} />
    {(!filePath || query) && <div className={`file-list ${filePath ? "" : "full"}`} data-testid="file-list">{listed.map((path) => <button key={path} onClick={() => { onFile(path); setQuery(""); }}>{path}</button>)}{!files.length && <div className="pane-empty">没有可预览的文件</div>}</div>}
    {filePath && <><div className="file-heading" title={file?.path ?? preview?.path ?? extracted?.path ?? filePath}>{file?.path ?? preview?.path ?? extracted?.path ?? filePath}{line ? <span className="file-line" data-testid="file-line">第 {line} 行</span> : null}
      {hasSource(format) && <span className="file-modes" role="group" aria-label="显示方式">
        <button data-testid="file-mode-preview" aria-pressed={!showSource} onClick={() => setMode("preview")}>预览</button>
        <button data-testid="file-mode-source" aria-pressed={showSource} onClick={() => setMode("source")}>源码</button></span>}
      <span className="badge">只读</span></div>
      {body}
    </>}
  </div>;
}

const sizeText = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
