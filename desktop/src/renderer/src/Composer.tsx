import { lazy, Suspense, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref, type ReactNode } from "react";
import type { EffortLevel, FilesTarget, ImageMeta, Mode, SessionAux, SessionView } from "../../shared/types";
import { canContinueTurn, contextMeter, effortName, fuzzyFiles } from "./presentation";
import { pastedFiles, slashMenu } from "./composer-extras";
import { concreteEffort } from "../../shared/effort";
import { MAX_USER_IMAGES, MAX_USER_IMAGE_TOTAL_BYTES } from "../../../../src/limits";
import { MIB, fitDecision, fitImage } from "./image-fit";

import { Icon } from "./Icon";
import { shortcutLabel, windows } from "./host-ui";
import { withSideCommand } from "./SideQuestionCard";
const PluginStatus = lazy(() => import("./plugins/PluginStatus"));
const KeepWarmButton = lazy(() => import("./plugins/KeepWarmButton"));

const api = window.heyclaude;
const MODES: Array<{ id: Mode; label: string; hint: string }> = [
  { id: "ask", label: "每次询问", hint: "由 Claude Code 发起操作审批" },
  { id: "acceptEdits", label: "自动编辑", hint: "自动改文件，其余审批由 Claude Code 发起" },
  { id: "auto", label: "Auto", hint: "由 Claude Code 自动判断，需要时询问" },
  { id: "plan", label: "计划", hint: "先调查并审阅计划，操作由 Claude Code 审批" },
  { id: "bypass", label: "Bypass", hint: "什么都不问：危险命令、读凭据文件、访问内网也直接执行" },
];
/** Owner's decision (2026-11-24): switching into Bypass is confirmed every time; this is the confirmation's text. */
export const BYPASS_CONFIRM = "切换到 Bypass 模式？\n\n之后这个会话里 Claude 的所有操作都直接执行，不再询问，包括删除文件、危险命令、读取密钥和凭据文件、访问内网地址、修改定时任务。命令以你的身份在整台电脑上运行，不限于工作文件夹。\n\n只在你信任这次任务、并且会看着它的时候使用。";

/** What the conversation may do to the composer: the suggestion buttons fill and focus it. */
export interface ComposerHandle {
  setDraft(text: string): void; restoreDraft(text: string): void; focus(): void;
  /** Puts a message back (issues #83, #84): its text before what is in the box, its images after those attached. */
  restoreMessage(text: string, images: Uint8Array[]): void;
}

/**
 * Issue #21: an image waiting in the composer. Its bytes stay in this window until the message is sent; the main
 * process checks them again, and afterwards only the type and size are kept.
 */
export interface Attachment { id: string; bytes: Uint8Array; meta: ImageMeta & { bytes: number }; preview?: string; shrunkFrom?: number }

const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;
export const isImageFile = (file: { type: string; name: string }) => file.type.startsWith("image/") || IMAGE_FILE.test(file.name);
/** The type a file says it has (dropped files may carry none): enough to choose how to shrink it. */
const claimedType = (file: { type: string; name: string }) => file.type
  || ({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" } as Record<string, string>)[/\.(\w+)$/.exec(file.name)?.[1]?.toLowerCase() ?? ""] || "";
/** The pasted files to attach: only when the clipboard has no plain text (copying table cells also carries a picture of them). */
export function pastedImages(data: { types: readonly string[]; files: ArrayLike<File> }): File[] {
  if (data.types.includes("text/plain")) return [];
  return Array.from(data.files).filter(isImageFile);
}
/** Why one more image cannot join the attachments, if it cannot. */
export function attachmentProblem(current: Array<{ meta: { bytes: number } }>, next: { bytes: number }): string | undefined {
  if (current.length >= MAX_USER_IMAGES) return `一条消息最多带 ${MAX_USER_IMAGES} 张图片`;
  if (current.reduce((total, a) => total + a.meta.bytes, 0) + next.bytes > MAX_USER_IMAGE_TOTAL_BYTES) return `一条消息里的图片加起来最多 ${MAX_USER_IMAGE_TOTAL_BYTES / 1024 / 1024} MiB`;
  return undefined;
}
const readPreview = (file: Blob) => new Promise<string | undefined>((resolve) => {
  if (typeof FileReader === "undefined") { resolve(undefined); return; }
  const reader = new FileReader();
  reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : undefined);
  reader.onerror = () => resolve(undefined);
  reader.readAsDataURL(file);
});

/**
 * The draft lives here, not in the conversation (issue #19): a keystroke re-renders the composer alone, never the
 * message list. `initialDraft` and `onDraftChange` are the seam for keeping a draft per session (issue #20).
 * `onSend` gets the text; the box is cleared at once and the text put back if sending fails.
 */
export function Composer({ view, mode, onMode, onError, files, onSend, onQueue, onContinue, initialDraft = "", onDraftChange, onImagesChange, ref, welcome, environment, onEnvironment, onModel, filesTarget }: {
  view: SessionView; mode: Mode; onMode: (m: Mode) => void; onError: (e: unknown) => void;
  files: string[]; onSend: (text: string, images: Uint8Array[]) => Promise<void>; onContinue?: () => void;
  /** Issue #93: sends the message after the running turn ends (onSend while busy joins the running turn). */
  onQueue?: (text: string, images: Uint8Array[]) => Promise<void>;
  welcome?: boolean; environment?: ReactNode; onEnvironment?: () => void;
  /** Where dropped files resolve: the session (default), or on the start page the chosen folder (undefined: none chosen yet). */
  filesTarget?: FilesTarget;
  onModel?: (choice: { model?: string; effort?: EffortLevel | null }) => void;
  initialDraft?: string; onDraftChange?: (text: string) => void; ref?: Ref<ComposerHandle>;
  /** Issue #83: the attached images changed (added, removed, sent, put back). */
  onImagesChange?: (images: Uint8Array[]) => void;
}) {
  const [draft, setDraftState] = useState(initialDraft);
  const dismissedSuggestion = useRef<SessionView["promptSuggestion"]>(undefined);
  const incomingSuggestion = useRef(view.promptSuggestion);
  incomingSuggestion.current = view.promptSuggestion;
  const draftChanged = useRef(onDraftChange);
  draftChanged.current = onDraftChange;
  const setDraft = (text: string) => { dismissedSuggestion.current = incomingSuggestion.current; setDraftState(text); draftChanged.current?.(text); };
  const imagePicker = useRef<HTMLInputElement>(null);
  const attachMenu = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const restoreDraft = (text: string) => setDraft([text, latestDraft.current].filter(Boolean).join("\n"));
  useImperativeHandle(ref, () => ({ setDraft, restoreDraft, focus: () => input.current?.focus(),
    restoreMessage: (text, images) => { if (text) restoreDraft(text); void restoreImages(images); } }), []);
  const mounted = useRef(true);
  const shown = useRef(view.meta?.id);
  shown.current = view.meta?.id;
  const [caret, setCaret] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [selection, setSelection] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [attachments, setAttachmentsState] = useState<Attachment[]>([]);
  const attached = useRef<Attachment[]>([]);
  attached.current = attachments;
  const imagesChanged = useRef(onImagesChange);
  imagesChanged.current = onImagesChange;
  // Issue #83: every change of the attached images is reported, so the draft keeps them too.
  const setAttachments = (next: Attachment[]) => { attached.current = next; setAttachmentsState(next); imagesChanged.current?.(next.map(a => a.bytes)); };
  /** Images put back from a saved draft or a message that did not go out: checked again like newly attached ones. */
  async function restoreImages(list: Uint8Array[]) {
    for (const bytes of list) {
      try {
        const meta = await api.inspectImage(bytes);
        if (!mounted.current || attachmentProblem(attached.current, meta)) return;
        const preview = await readPreview(new Blob([bytes as BlobPart], { type: meta.mimeType }));
        if (!mounted.current) return;
        setAttachments([...attached.current, { id: `${Date.now()}-${Math.random()}`, bytes, meta, preview }]);
      } catch { /* an image that no longer reads as one is left out */ }
    }
  }
  useEffect(() => {
    if (draft || attachments.length) dismissedSuggestion.current = view.promptSuggestion;
  }, [draft, attachments.length, view.promptSuggestion]);
  const suggestion = !draft && !attachments.length && view.live && view.status === "ready" && view.aux?.queueAhead === undefined &&
    dismissedSuggestion.current !== view.promptSuggestion ? view.promptSuggestion?.text : undefined;
  const busy = view.status === "busy";
  const reconnecting = view.status === "reconnecting";
  // Issue #17: a server that queues messages takes one while Claude works; it joins the running turn's input.
  const canQueue = view.live && busy && view.aux?.queueMessages === true;
  // While a saved conversation reconnects silently, sending waits for it in the main process.
  const canSend = view.aux?.queueAhead === undefined && (view.live && (view.status === "ready" || canQueue) || !!view.autoResuming || !!view.resumeOnSend) && (!!draft.trim() || attachments.length > 0);
  // “继续” only by clicking: Enter on an empty box does nothing, and it is never focused for you.
  const canContinue = view.aux?.queueAhead === undefined && !!onContinue && view.live && view.status === "ready" && !draft.trim() && canContinueTurn(view.items) && !attachments.length;
  // Issue #93: while Claude works, Enter queues the message for the next turn and ⌘Enter puts it into this one.
  const canQueueNext = !!onQueue && view.live && busy && view.aux?.queueAhead === undefined && (!!draft.trim() || attachments.length > 0);
  const timing = !!onQueue && view.live && busy;
  function send(how: "now" | "next" = "now") {
    if (how === "now" ? !canSend : !canQueueNext) return;
    const deliver = how === "now" ? onSend : onQueue!;
    const text = draft;
    const images = attachments;
    setDraft("");
    setAttachments([]);
    Promise.resolve().then(() => deliver(text, images.map((a) => a.bytes))).catch((e) => {
      if (mounted.current) { setDraft(text); setAttachments(images); }
      onError(e);
    });
  }
  /** Issue #21: pasted or dropped images. A server that cannot take them gets none: say so instead of attaching. */
  async function attach(images: File[]) {
    if (!images.length) return;
    if (view.aux?.images !== true) { onError(new Error("图片没有添加：这个服务器不支持随消息发送图片，请升级服务器。")); return; }
    for (const file of images) {
      try {
        if (attached.current.length >= MAX_USER_IMAGES) { onError(new Error(`图片没有添加：一条消息最多带 ${MAX_USER_IMAGES} 张图片`)); return; }
        // Too large for Claude (or for what is left of this message): shrink it here instead of refusing it.
        const used = attached.current.reduce((total, a) => total + a.meta.bytes, 0);
        let bytes = new Uint8Array(await file.arrayBuffer());
        const decision = fitDecision(bytes.byteLength, claimedType(file), used);
        if ("problem" in decision) { onError(new Error(`${file.name || "图片"} 没有添加：${decision.problem}`)); continue; }
        let blob: Blob = file, shrunkFrom: number | undefined;
        if ("target" in decision) {
          const fitted = await fitImage(file, claimedType(file), decision.target).catch(() => undefined);
          if (!fitted) { onError(new Error(`${file.name || "图片"} 没有添加：图片太大（${MIB(bytes.byteLength)}），压缩后仍然放不下`)); continue; }
          shrunkFrom = bytes.byteLength; blob = fitted.blob;
          bytes = new Uint8Array(await blob.arrayBuffer());
        }
        const meta = await api.inspectImage(bytes);
        if (!mounted.current) return;
        const problem = attachmentProblem(attached.current, meta);
        if (problem) { onError(new Error(`图片没有添加：${problem}`)); return; }
        const attachment: Attachment = { id: `${Date.now()}-${Math.random()}`, bytes, meta, preview: await readPreview(blob), shrunkFrom };
        if (!mounted.current) return;
        setAttachments([...attached.current, attachment]);
      } catch (e) { onError(e); }
    }
  }
  // The / menu, as in Claude: Claude Code's commands while the first word is being typed. Choosing one only fills the
  // box; the message is sent (and the command run by Claude Code) when you press Enter again.
  const [slashDismissed, setSlashDismissed] = useState(false);
  // `/btw` joins the list where this session's server answers side questions (SideQuestionCard.tsx).
  const commands = useMemo(() => withSideCommand(view.aux?.commands, view), [view.aux?.commands, view.aux?.sideQuestion, view.live]);
  // Skills from this computer's ~/.claude/skills, listed after Claude Code's commands when the server was told about them.
  const skills = view.aux?.localSkills;
  const slash = !reconnecting && !slashDismissed && (commands?.length || skills?.length) ? draft.slice(0, caret).match(/^\/([^\s/]*)$/) : null;
  const slashQuery = slash ? slash[1].toLowerCase() : null;
  const commandMatches = useMemo(() => slashQuery === null ? [] : slashMenu(commands, skills, slashQuery), [commands, skills, slashQuery]);
  useEffect(() => { setSelection(0); }, [slashQuery]);
  function chooseCommand(name: string) {
    const rest = draft.replace(/^\/[^\s/]*/, "");
    const next = `/${name}${rest.startsWith(" ") ? rest : " " + rest}`;
    setDraft(next); setSlashDismissed(true);
    const at = name.length + 2;
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(at, at); });
  }
  const match = !welcome && !reconnecting && !dismissed && draft.slice(0, caret).match(/(?:^|\s)@([^\s@]*)$/);
  const query = match ? match[1] : null;
  const matches = useMemo(() => query === null ? [] : fuzzyFiles(files, query, 12), [files, query]);
  useEffect(() => { setSelection(0); }, [query]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (input.current) { input.current.style.height = "auto"; input.current.style.height = Math.min(input.current.scrollHeight, 180) + "px"; }
  }, [draft]);
  function insert(path: string, formatted = false) {
    const current = input.current?.value ?? draft;
    const position = input.current?.selectionStart ?? current.length;
    const currentMatch = !dismissed && current.slice(0, position).match(/(?:^|\s)@([^\s@]*)$/);
    const start = currentMatch ? position - currentMatch[1].length - 1 : position;
    const end = currentMatch ? position : (input.current?.selectionEnd ?? start);
    const text = !formatted && /\s/.test(path) ? `\`${path}\`` : path;
    const next = current.slice(0, start) + text + " " + current.slice(end);
    setDraft(next); setDismissed(true);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(start + text.length + 1, start + text.length + 1); });
  }
  // The start page has no session yet: dropped files resolve against the folder chosen there.
  const target: FilesTarget | undefined = welcome ? filesTarget : view.meta?.id;
  async function drop(filesToDrop: File[]) {
    if (welcome && !target && filesToDrop.some((file) => !isImageFile(file))) { onError(new Error("先选择工作文件夹，再拖入文件"));
      return; }
    const paths: string[] = [];
    const images: File[] = [];
    const outside: string[] = [];
    let refused = false;
    for (const file of filesToDrop) {
      let absolute = "";
      try {
        absolute = api.droppedFilePath(file);
        if (!absolute) throw new Error("missing path");
        if (!target) throw new Error("no workspace");
        paths.push(await api.resolveWorkspacePath(target, absolute));
      } catch {
        // Issue #21: an image from outside the workspace (Finder, a browser) is sent with the message, not referenced.
        if (isImageFile(file)) images.push(file);
        // Other files and folders from this computer can be copied into the workspace (one click, below).
        else if (absolute) outside.push(absolute);
        else refused = true;
      }
    }
    if (!mounted.current) return;
    if (paths.length) insert(paths.map((p) => /\s/.test(p) ? `\`${p}\`` : p).join(" "), true);
    if (outside.length) setOutside(outside);
    if (refused) onError(new Error("只能引用当前工作区内的文件；工作区外只能拖入图片"));
    await attach(images);
  }
  // Files dropped from outside the workspace, waiting for "复制到工作区". Copying is the user's click, never automatic.
  const [outside, setOutside] = useState<string[]>([]);
  const [importing, setImporting] = useState(false);
  // "添加文件…": the main process opens the file dialog and sorts what was chosen like dropped files. Choosing a file
  // there is the user's own act, so files from outside the workspace are copied in without the bar's second click.
  const [copying, setCopying] = useState(false);
  async function pickFiles() {
    const session = view.meta?.id;
    if (welcome || reconnecting || !session) return;
    try {
      const picked = await api.pickFiles(session);
      if (!picked || !mounted.current) return;
      if (picked.problems.length) onError(new Error(picked.problems.join("\n")));
      const paths = [...picked.inside];
      if (picked.outside.length) {
        setCopying(true);
        try { paths.push(...await api.importToWorkspace(session, picked.outside)); }
        catch (error) { onError(error); }
        finally { if (mounted.current) setCopying(false); }
      }
      if (!mounted.current || shown.current !== session) return;
      if (paths.length) insert(paths.map((p) => /\s/.test(p) ? `\`${p}\`` : p).join(" "), true);
      await attach(picked.images.map((image) => new File([image.bytes as BlobPart], image.name, { type: image.mimeType })));
    } catch (error) { onError(error); }
  }
  async function importOutside() {
    setImporting(true);
    try {
      if (!target) throw new Error("先选择工作文件夹");
      const copied = await api.importToWorkspace(target, outside);
      if (!mounted.current) return;
      setOutside([]);
      insert(copied.map((p) => /\s/.test(p) ? `\`${p}\`` : p).join(" "), true);
    } catch (error) { onError(error); }
    finally { if (mounted.current) setImporting(false); }
  }
  // Issue #88: a waiting image opened large before sending, the others a click or an arrow key away.
  const [viewing, setViewing] = useState<string | null>(null);
  const viewable = attachments.filter(a => a.preview);
  const viewed = viewable.findIndex(a => a.id === viewing);
  return <>{viewed >= 0 && <ImageViewer images={viewable} index={viewed} onIndex={i => setViewing(viewable[i].id)} onClose={() => { setViewing(null); input.current?.focus(); }}
      onRemove={a => { const rest = viewable.filter(x => x !== a); setViewing(rest[Math.min(viewed, rest.length - 1)]?.id ?? null); setAttachments(attached.current.filter(x => x !== a)); }} />}
    {!!view.aux?.nextQueue?.length && view.meta?.localId && <NextQueue queue={view.aux.nextQueue} paused={!!view.aux.nextPaused} localId={view.meta.localId} onError={onError}
      canInsert={busy ? canQueue : view.live && view.status === "ready"}
      onWithdraw={(text, images) => { if (text) restoreDraft(text); void restoreImages(images); input.current?.focus(); }} />}
    <div className={`composer ${dragging ? "dragging" : ""}`}
    onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); if (!reconnecting) { e.dataTransfer.dropEffect = "copy"; setDragging(true); } } }}
    onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
    onDrop={(e) => { e.preventDefault(); setDragging(false); if (!reconnecting) void drop(Array.from(e.dataTransfer.files)); }}>
    {outside.length > 0 && <div className="import-bar" data-testid="import-bar" role="status">
      <span title={outside.join("\n")}>{outside.length === 1 ? `${outside[0].split(/[\\/]/).pop()} 不在工作区里` : `${outside.length} 个文件不在工作区里`}</span>
      <button className="link" data-testid="import-confirm" disabled={importing} onClick={() => void importOutside()}>{importing ? "正在复制…" : "复制到工作区"}</button>
      <button className="link muted" data-testid="import-cancel" disabled={importing} onClick={() => setOutside([])}>取消</button>
    </div>}
    {copying && <div className="import-bar" data-testid="import-progress" role="status"><span>正在复制到工作区…</span></div>}
    {slashQuery !== null && <div className="file-picker command-picker" id="slash-command-options" role="listbox" aria-label="命令" data-testid="command-picker">
      <div className="file-picker-label">命令 <span>↑↓ 选择 · Enter 或 Tab 填入 · Esc 关闭</span></div>
      {commandMatches.length ? commandMatches.map((c, i) => <button key={`${c.local ? "local:" : ""}${c.name}`} id={`command-option-${i}`} role="option" aria-selected={i === selection} className={i === selection ? "selected" : ""}
        onMouseDown={(e) => e.preventDefault()} onClick={() => chooseCommand(c.name)} title={c.description}>
        <span className="command-name">/{c.name}</span>{c.local ? <span className="command-local">本机技能</span> : c.argumentHint && <span className="command-hint">{c.argumentHint}</span>}
        {c.description && <span className="command-description">{c.description}</span>}
      </button>) : <div className="empty">没有匹配的命令</div>}
    </div>}
    {query !== null && <div className="file-picker" id="workspace-file-options" role="listbox" aria-label="工作区文件">
      <div className="file-picker-label">引用文件 <span>↑↓ 选择 · Enter 插入 · Esc 关闭</span></div>
      {matches.length ? matches.map((path, i) => <button key={path} id={`file-option-${i}`} role="option" aria-selected={i === selection} className={i === selection ? "selected" : ""} onMouseDown={(e) => e.preventDefault()} onClick={() => insert(path)}>{path}</button>) : <div className="empty">没有匹配的文件</div>}
    </div>}
    {attachments.length > 0 && <div className="composer-attachments" data-testid="composer-attachments">
      {attachments.map((a, i) => <div key={a.id} className="attachment" title={`${attachmentLabel(a)}${a.preview ? "\n点击放大" : ""}`}>
        {a.preview ? <button className="attachment-open" data-testid="attachment-open" aria-label={`放大查看第 ${i + 1} 张图片`} onClick={() => setViewing(a.id)}><img src={a.preview} alt="" /></button>
          : <span className="attachment-kind">{a.meta.mimeType.replace(/^image\//, "").toUpperCase()}</span>}
        <button className="attachment-remove" aria-label="移除图片" title="移除" onClick={() => setAttachments(attachments.filter((x) => x !== a))}>×</button>
      </div>)}
    </div>}
    <div className="composer-line">
    <button className="icon-button attach-button" popoverTarget={welcome ? undefined : "attachment-menu"} onClick={welcome ? onEnvironment : undefined}
      title={welcome ? "选择工作环境" : "添加文件或图片"} aria-label={welcome ? "选择工作环境" : "添加文件或图片"} disabled={reconnecting}><Icon name="plus" /></button>
    <div popover="auto" className="header-menu" id="attachment-menu" ref={attachMenu}>
      <button onClick={() => {
        attachMenu.current?.hidePopover();
        const pos = input.current?.selectionStart ?? draft.length;
        const before = draft.slice(0, pos);
        const prefix = /\S$/.test(before) ? " @" : "@";
        setDraft(before + prefix + draft.slice(input.current?.selectionEnd ?? pos)); setCaret(pos + prefix.length); setDismissed(false);
        requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(pos + prefix.length, pos + prefix.length); });
      }}>引用工作区文件</button>
      <button onClick={() => { attachMenu.current?.hidePopover(); imagePicker.current?.click(); }}>附加图片…</button>
      <button data-testid="attach-files" disabled={copying} onClick={() => { attachMenu.current?.hidePopover(); void pickFiles(); }}>添加文件…</button>
    </div>
    <input hidden ref={imagePicker} type="file" multiple accept="image/png,image/jpeg,image/gif,image/webp" onChange={e => {
      const selected = Array.from(e.target.files ?? []); e.target.value = ""; void attach(selected);
    }} />
    <textarea ref={input} data-testid="composer-input" aria-label="发送消息" value={draft} disabled={reconnecting || (welcome && !view.live)} placeholder={suggestion ?? (welcome ? "描述任务或提出问题…" : reconnecting ? "重新连接中… 草稿已保留" : timing ? (canQueue ? `Enter 排到下一轮 · ${shortcutLabel}Enter 插入本轮` : "Enter 排到下一轮发送") : canQueue ? "补充一句… Claude 会在下一步读到" : view.status === "ready" || busy || view.autoResuming || view.resumeOnSend ? "回复 Claude… 输入 @ 引用文件" : "正在连接…")} rows={1}
      aria-controls={slashQuery !== null ? "slash-command-options" : query !== null ? "workspace-file-options" : undefined}
      aria-activedescendant={slashQuery !== null && commandMatches.length ? `command-option-${selection}` : query !== null && matches.length ? `file-option-${selection}` : undefined}
      onChange={(e) => { setDraft(e.target.value); setCaret(e.target.selectionStart); setDismissed(false); setSlashDismissed(false); }}
      onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
      onPaste={(e) => {
        if (reconnecting) return;
        // Files copied in Finder or Explorer behave like dropped ones; pasted pictures are attached as before.
        const pasted = pastedFiles(e.clipboardData, (file) => api.droppedFilePath(file));
        if (!pasted.images.length && !pasted.files.length) return;
        e.preventDefault();
        void attach(pasted.images);
        if (pasted.files.length) void drop(pasted.files);
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (suggestion && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey &&
            (e.key === "Tab" || e.key === "ArrowRight" && e.currentTarget.selectionEnd === draft.length)) {
          e.preventDefault();
          setDraft(suggestion);
          return;
        }
        if (slashQuery !== null) {
          if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setSlashDismissed(true); return; }
          if (commandMatches.length && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); setSelection((s) => (s + (e.key === "ArrowUp" ? -1 : 1) + commandMatches.length) % commandMatches.length); return; }
          if (commandMatches.length && (e.key === "Tab" || e.key === "Enter" && !e.shiftKey)) { e.preventDefault(); chooseCommand(commandMatches[Math.min(selection, commandMatches.length - 1)].name); return; }
        }
        if (query !== null) {
          if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setDismissed(true); return; }
          if (matches.length && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); setSelection((s) => (s + (e.key === "ArrowUp" ? -1 : 1) + matches.length) % matches.length); return; }
          if (matches.length && e.key === "Enter" && !e.shiftKey) { e.preventDefault(); insert(matches[Math.min(selection, matches.length - 1)]); return; }
        }
        if (e.key === "ArrowUp" && !draft) {
          const last = view.items.findLast((i) => i.kind === "user");
          if (last?.kind === "user") { e.preventDefault(); setDraft(last.text); }
        }
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          const insert = windows ? e.ctrlKey && !e.metaKey : e.metaKey && !e.ctrlKey;
          send(timing && !insert ? "next" : "now");
        }
      }} />
      {busy ? <div className="composer-actions">
          {timing ? canQueueNext && <button className="send" data-testid="send" onClick={() => send("next")} title={`排队，这一轮结束后发送（Enter）${canQueue ? ` · ${shortcutLabel}Enter 直接插入本轮` : ""}`} aria-label="排队发送"><Icon name="send" /></button>
            : canSend && <button className="send" data-testid="send" onClick={() => send()} title="发送，Claude 会在下一步读到（Enter）" aria-label="发送"><Icon name="send" /></button>}
          <button className="stop" data-testid="interrupt" onClick={() => api.interrupt().catch(onError)} title="停止（Esc）" aria-label="停止"><Icon name="stop" /></button>
        </div>
        : canContinue ? <button className="send continue" data-testid="continue" onClick={onContinue} title="接着做：先检查停下时正在执行的命令有没有生效">继续</button>
        : <button className="send" data-testid="send" disabled={!canSend} onClick={() => send()} title="发送（Enter）" aria-label="发送"><Icon name="send" /></button>}
    </div>
    {dragging && <div className="drop-hint">松开以引用工作区文件{view.aux?.images ? "，或添加图片" : ""}</div>}
  </div>
      <div className="composer-options">
        {environment}
        {window.heyPlugins && <div className="composer-plugins"><Suspense fallback={null}>{!welcome && <KeepWarmButton view={view} onError={onError} />}<PluginStatus /></Suspense></div>}
        {(welcome || view.live) && view.aux?.model?.canSwitch ? <ModelMenu onChoose={onModel} state={view.aux.model} ready={view.status === "ready" && view.aux?.queueAhead === undefined} onError={onError} />
          : <span className="composer-model" title={view.meta?.model}>{modelLabel(view.meta?.model || "默认模型")}</span>}
        <ModeMenu mode={mode} onMode={onMode} scheduled={!!view.meta?.taskId} nativeAuto={view.aux?.nativeAuto} />
        {(welcome || view.aux?.memory || view.aux?.context || view.aux?.subscription) && <ContextMeter memory={view.aux?.memory} subscription={view.aux?.subscription} context={view.aux?.context} welcome={welcome} canCompact={view.live && view.aux?.canCompact === true} ready={view.status === "ready" && view.aux?.queueAhead === undefined} onError={onError} />}
      </div>
  </>;
}

/**
 * Issue #93: messages waiting for the next turn, as a tray on top of the composer (like Codex's queued follow-ups).
 * Each can go into the running turn now, back into the box to edit, or away.
 */
function NextQueue({ queue, paused, localId, canInsert, onWithdraw, onError }: {
  queue: NonNullable<SessionAux["nextQueue"]>; paused: boolean; localId: string; canInsert: boolean; onError: (e: unknown) => void;
  onWithdraw: (text: string, images: Uint8Array[]) => void;
}) {
  const take = (id: string, back: boolean) => void api.withdrawNext(localId, id).then(r => { if (r && back) onWithdraw(r.text, r.images); }).catch(onError);
  return <div className="next-queue" data-testid="next-queue" role="region" aria-label="排队到下一轮的消息">
    <div className="next-queue-head"><span>{paused ? "你停止了这一轮，排队的消息先不发" : `排队中 · ${queue.length} 条，这一轮结束后依次发送`}</span>
      {paused && <><button className="link" data-testid="next-resume" onClick={() => void api.resumeNext(localId).catch(onError)}>继续发送</button>
        <button className="link muted" data-testid="next-clear" onClick={() => void api.clearNext(localId).catch(onError)}>清空</button></>}</div>
    {queue.map(q => <div className="next-queue-item" key={q.id}>
      <Icon name="clock" size={13} />
      <span className="next-queue-text" title={q.text}>{q.text.split("\n")[0] || "（图片）"}</span>
      {q.images > 0 && <span className="next-queue-images">{q.images} 张图</span>}
      <span className="next-queue-actions">
        <button className="link" data-testid="next-insert" disabled={!canInsert} title={canInsert ? "现在插入正在进行的这一轮，Claude 在下一步读到" : "这个服务器不支持在运行中补充消息，请升级服务器"}
          onClick={() => void api.insertNext(localId, q.id).catch(onError)}>插入本轮</button>
        <button className="link muted" data-testid="next-withdraw" title="放回输入框修改" onClick={() => take(q.id, true)}>编辑</button>
        <button className="next-queue-delete" data-testid="next-delete" aria-label="删除这条排队的消息" title="删除" onClick={() => take(q.id, false)}>×</button>
      </span>
    </div>)}
  </div>;
}

const attachmentLabel = (a: Attachment) => `${a.meta.mimeType}${a.meta.width ? ` · ${a.meta.width}×${a.meta.height}` : ""}${a.shrunkFrom ? ` · 已从 ${MIB(a.shrunkFrom)} 压缩到 ${MIB(a.meta.bytes)}` : ` · ${MIB(a.meta.bytes)}`}`;

/** Issue #88: the composer's images, one at a time and large. Esc closes; ← and → go to the previous and next one. */
function ImageViewer({ images, index, onIndex, onClose, onRemove }: {
  images: Attachment[]; index: number; onIndex: (i: number) => void; onClose: () => void; onRemove: (a: Attachment) => void;
}) {
  const image = images[index];
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => { root.current?.focus(); }, []);
  const go = (step: number) => onIndex((index + step + images.length) % images.length);
  return <div className="overlay image-viewer" ref={root} tabIndex={-1} role="dialog" aria-modal="true" aria-label="查看待发送的图片" data-testid="image-viewer"
    onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}
    onKeyDown={e => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
      else if (images.length > 1 && (e.key === "ArrowLeft" || e.key === "ArrowRight")) { e.preventDefault(); go(e.key === "ArrowLeft" ? -1 : 1); }
    }}>
    <figure>
      <img src={image.preview} alt={`待发送的第 ${index + 1} 张图片`} />
      <figcaption>
        <span>{images.length > 1 ? `${index + 1} / ${images.length} · ` : ""}{attachmentLabel(image)}</span>
        <span className="spacer" />
        <button className="link danger-link" data-testid="image-viewer-remove" onClick={() => onRemove(image)}>移除这张</button>
        <button className="link" onClick={onClose}>关闭</button>
      </figcaption>
    </figure>
    {images.length > 1 && <>
      <button className="image-viewer-nav prev" aria-label="上一张" onClick={() => go(-1)}>‹</button>
      <button className="image-viewer-nav next" aria-label="下一张" onClick={() => go(1)}>›</button>
    </>}
  </div>;
}

function ModeMenu({ mode, onMode, scheduled, nativeAuto }: { mode: Mode; onMode: (m: Mode) => void; scheduled: boolean; nativeAuto?: boolean }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const label = (id: Mode) => id === "auto" && nativeAuto !== undefined ? `Auto · ${nativeAuto ? "原生" : "本机规则"}` : MODES.find((m) => m.id === id)?.label;
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const blur = () => setOpen(false);
    document.addEventListener("mousedown", close);
    window.addEventListener("blur", blur);
    return () => { document.removeEventListener("mousedown", close); window.removeEventListener("blur", blur); };
  }, [open]);
  return <div className="mode-switch mode-dropdown" ref={root} onKeyDown={(e) => { if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(false); } }}>
    <button className={`mode-trigger${mode === "bypass" ? " bypass" : ""}`} data-testid="mode-menu" aria-label="审批模式" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>{label(mode)} <span>⌄</span></button>
    {open && <div className="mode-options" role="menu" aria-label="审批模式">
      {MODES.map((m) => <button key={m.id} role="menuitemradio" aria-checked={mode === m.id} className={`${mode === m.id ? "on" : ""}${m.id === "bypass" ? " bypass" : ""}`} data-testid={`mode-${m.id}`} disabled={scheduled && m.id === "plan"}
        onClick={() => { setOpen(false); if (m.id === "bypass" && mode !== "bypass" && !window.confirm(BYPASS_CONFIRM)) return; onMode(m.id); }}>
        <span>{label(m.id)}{mode === m.id && " ✓"}</span><small>{scheduled && m.id === "plan" ? "定时任务不能使用计划模式" : m.id === "auto" && !nativeAuto ? "本机规则，未明确允许时询问" : m.hint}</small>
      </button>)}
    </div>}
  </div>;
}

/** Closes a popover on an outside click; Escape is handled by its own keydown. */
function useOutsideClose(open: boolean, setOpen: (open: boolean) => void) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const blur = () => setOpen(false);
    document.addEventListener("mousedown", close);
    window.addEventListener("blur", blur);
    return () => { document.removeEventListener("mousedown", close); window.removeEventListener("blur", blur); };
  }, [open]);
  return root;
}

function modelLabel(id: string) {
  const version = /^claude-(sonnet|opus|haiku)-(\d+)-(\d+)$/i.exec(id);
  if (!version) return id;
  const family = version[1];
  return `${family[0].toUpperCase()}${family.slice(1)} ${version[2]}.${version[3]}`;
}

const ALL_EFFORTS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * Issue #18: model and effort between turns. The list is Claude Code's built-in one; a third-party gateway may not
 * serve every entry, so a typed model ID is always allowed and the current one stays selectable.
 */
function ModelMenu({ state, ready, onError, onChoose }: { onChoose?: (c: { model?: string; effort?: EffortLevel | null }) => void; state: NonNullable<SessionAux["model"]>; ready: boolean; onError: (e: unknown) => void }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const root = useOutsideClose(open, setOpen);
  const models = state.models ?? [];
  const known = models.find((m) => m.id === state.model) ?? models.find((m) => m.resolved === state.model);
  const efforts = known?.efforts?.length ? known.efforts : ALL_EFFORTS;
  const choose = (choice: { model?: string; effort?: EffortLevel | null }) => { setOpen(false); if (onChoose) onChoose(choice); else void api.setModel(choice).catch(onError); };
  // Always a real level: what was asked for, or the default (high), moved to the nearest one this model offers.
  const effort = concreteEffort(state.effort, efforts);
  const label = `${modelLabel(known && known.id !== state.model ? state.model : known?.name ?? state.model)} ${effortName(effort)}`;
  return <div className="mode-switch mode-dropdown model-dropdown" ref={root} onKeyDown={(e) => { if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(false); } }}>
    <button className="mode-trigger model-trigger" data-testid="model-menu" aria-label="模型和推理强度" aria-haspopup="menu" aria-expanded={open} disabled={!ready}
      title={ready ? state.model : "这一轮结束后才能切换模型"} onClick={() => setOpen(!open)}>{label} <span>⌄</span></button>
    {open && <div className="mode-options model-options" role="menu" aria-label="模型">
      <div className="menu-label">模型</div>
      {!known && <button role="menuitemradio" aria-checked className="on" onClick={() => setOpen(false)}><span>{state.model} ✓</span><small>当前型号（不在 Claude Code 的内置列表里）</small></button>}
      {models.map((m) => <button key={m.id} role="menuitemradio" aria-checked={m === known} className={m === known ? "on" : ""} onClick={() => choose({ model: m.id })}>
        <span>{m.name}{m === known && " ✓"}</span><small>{m.resolved && m.resolved !== m.id ? `${m.id} → ${m.resolved}` : m.id}</small>
      </button>)}
      <form className="model-typed" onSubmit={(e) => { e.preventDefault(); const id = typed.trim(); if (id) { setTyped(""); choose({ model: id }); } }}>
        <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="其他型号，例如网关里的名字" aria-label="手填型号" spellCheck={false} />
        <button type="submit" disabled={!typed.trim()}>使用</button>
      </form>
      <div className="menu-label">推理强度</div>
      <div className="effort-row" role="group" aria-label="推理强度">
        {efforts.map((level) => <button key={level} role="menuitemradio" aria-checked={effort === level}
          className={effort === level ? "on" : ""} onClick={() => choose({ effort: level })}>{effortName(level)}</button>)}
      </div>
      <p className="menu-hint">换模型后，下一轮会按新模型重新读取整段上下文，提示缓存会失效一次。列表来自 Claude Code，第三方网关未必支持其中每个型号。</p>
    </div>}
  </div>;
}

/** Issue #18: how full the context window is; turns amber, then red, as automatic compaction gets close. */
function ContextMeter({ memory, context, subscription, welcome, canCompact, ready, onError }: { memory?: SessionAux["memory"]; context?: SessionAux["context"]; subscription?: SessionAux["subscription"]; welcome?: boolean; canCompact: boolean; ready: boolean; onError: (e: unknown) => void }) {
  const [open, setOpen] = useState(false);
  const root = useOutsideClose(open, setOpen);
  const [hover, setHover] = useState(false);
  const meter = context ? contextMeter(context) : { percent: 0, level: "ok", title: welcome ? "新会话上下文 0%" : "本会话上下文暂无数据" };
  const { rate, plan } = subscription ?? {};
  const level = rate?.status === "rejected" ? "high" : rate?.status === "allowed_warning" && meter.level !== "high" ? "warn" : meter.level;
  const time = (at: number) => new Date(at).toLocaleString("zh-CN", { weekday: "short", hour: "2-digit", minute: "2-digit" });

  return <div className="context-meter-wrap" ref={root} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} onKeyDown={(e) => { if (e.key === "Escape" && (open || hover)) { e.stopPropagation(); setOpen(false); setHover(false); } }}>
    <button className={`context-meter ${level}`} data-testid="context-meter" aria-label={meter.title} aria-expanded={open || hover} onClick={() => { setHover(false); setOpen(!open); }}>
      <span className="context-ring" style={{ ["--used" as string]: `${context ? meter.percent : Math.max(0, ...(plan?.windows.map(w => w.percent) ?? []))}%` }} aria-hidden="true" /><span className="sr-only">{meter.percent}%</span>
    </button>
    {(open || hover) && <div className="context-popover" role="dialog" aria-label="上下文">
      <p>{meter.title}</p>
      {memory && <p>服务器内存 {(memory.used / 1024 ** 3).toFixed(1)} / {(memory.limit / 1024 ** 3).toFixed(1)} GB</p>}
      {subscription && <section className="quota-details"><strong>订阅用量</strong>
        {plan?.windows.map(w => <div key={w.label}><span>{w.label}</span><b>{Math.round(w.percent)}%</b>
          {w.resetsAt !== undefined && <small>{time(w.resetsAt)} 重置</small>}</div>)}
        {plan?.overage && <div><span>超额用量</span><b>{!plan.overage.enabled ? "未启用" : plan.overage.percent === undefined ? "已启用" : Math.round(plan.overage.percent) + "%"}</b>
          {plan.overage.usedCredits !== undefined && <small>{plan.overage.usedCredits} / {plan.overage.monthlyLimit ?? "—"} 积分</small>}</div>}
        {plan && !plan.available && <small>订阅额度暂不可用</small>}
        {rate?.status === "allowed_warning" && <p className="quota-warning">接近额度上限</p>}
        {rate?.status === "rejected" && <p>额度已用完，{rate.resetsAt ? time(rate.resetsAt) + " 恢复" : "恢复时间待服务器更新"}</p>}
        {plan && <small>获取于 {new Date(plan.fetchedAt).toLocaleString("zh-CN")}</small>}
      </section>}
      {canCompact && <>
        <button className="secondary" data-testid="compact" disabled={!ready} onClick={() => { setOpen(false); void api.compact().catch(onError); }}>立即压缩</button>
        <small>压缩会把之前的对话总结成摘要，腾出空间；之后 Claude 只记得摘要里的内容。{ready ? "" : "这一轮结束后可用。"}</small>
      </>}
    </div>}
  </div>;
}
