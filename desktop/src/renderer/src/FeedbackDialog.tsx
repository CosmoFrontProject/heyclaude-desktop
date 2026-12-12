import { useEffect, useRef, useState } from "react";
import type { FeedbackDraft } from "../../shared/types";

export function FeedbackDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [type, setType] = useState<FeedbackDraft["type"]>("bug");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [includeDiagnostics, setIncludeDiagnostics] = useState(true);
  const [preview, setPreview] = useState("");
  const [previewFailed, setPreviewFailed] = useState(false);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    let active = true;
    window.heyclaude.feedbackDiagnostics().then(text => { if (active) setPreview(text); })
      .catch(() => { if (active) setPreviewFailed(true); });
    return () => { active = false; modal.close(); };
  }, []);
  const disabled = busy || !title.trim() || (includeDiagnostics && !preview);
  async function act(action: "copy" | "open") {
    if (disabled) return;
    setBusy(true);
    setStatus("");
    const draft = { type, title, description, includeDiagnostics };
    try {
      if (action === "copy") {
        await window.heyclaude.copyFeedback(draft);
        setStatus("已复制标题和正文。");
      } else {
        await window.heyclaude.openFeedback(draft);
        setStatus("请在 GitHub 页面确认提交。");
      }
    } catch {
      setStatus(action === "copy" ? "复制失败，请重试。" : "无法打开 GitHub，请重试或复制内容。");
    } finally { setBusy(false); }
  }
  return <dialog ref={dialog} className="dialog feedback-dialog" aria-labelledby="feedback-heading"
    onChange={() => setStatus("")} onKeyDown={e => e.stopPropagation()} onCancel={e => { e.preventDefault(); onClose(); }}>
    <h2 id="feedback-heading">反馈</h2>
    <p className="feedback-warning">反馈会公开显示在 GitHub 上，不要填写密钥、服务器地址、私人路径或对话内容。</p>
    <div className="feedback-types" role="radiogroup" aria-label="反馈类型">
      <label><input type="radio" name="feedback-type" checked={type === "bug"} onChange={() => setType("bug")} />Bug</label>
      <label><input type="radio" name="feedback-type" checked={type === "suggestion"} onChange={() => setType("suggestion")} />建议</label>
    </div>
    <label>标题（必填）<input required placeholder="用一句话概括，最多 120 字" value={title}
      onChange={e => setTitle(Array.from(e.target.value).slice(0, 120).join(""))} /></label>
    <label>描述<textarea rows={3} value={description} onChange={e => setDescription(e.target.value)}
      placeholder={type === "bug" ? "做了什么、期望什么、实际发生了什么" : "希望改进什么？在什么情况下会用到？"} /></label>
    <label className="feedback-check"><input type="checkbox" checked={includeDiagnostics}
      onChange={e => setIncludeDiagnostics(e.target.checked)} />附上诊断信息</label>
    {includeDiagnostics && <pre className="feedback-preview" aria-label="诊断信息预览">{preview || (previewFailed
      ? "无法读取诊断信息。取消勾选后仍可反馈。" : "正在读取诊断信息…")}</pre>}
    {status && <div className="hint" role="status">{status}</div>}
    <div className="dialog-actions">
      <button type="button" className="secondary" onClick={onClose}>取消</button>
      <button type="button" className="secondary" disabled={disabled} onClick={() => void act("copy")}>复制内容</button>
      <button type="button" className="primary" disabled={disabled} onClick={() => void act("open")}>在 GitHub 提交</button>
    </div>
  </dialog>;
}
