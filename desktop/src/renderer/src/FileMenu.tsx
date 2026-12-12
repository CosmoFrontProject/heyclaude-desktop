import { fileManager } from "./host-ui";
import { useEffect, useRef } from "react";
import type { FileAction } from "../../shared/types";

const api = window.heyclaude;

/**
 * Issue #20: right-click menu of a file link. Every action goes to the main process, which checks the path against
 * the workspace first; a file that would run is only shown in Finder. Nothing here approves or runs anything.
 */
export function FileMenu({ sessionId, target, onClose, onError, onNotice }: {
  sessionId: string; target: { path: string; line?: number; x: number; y: number };
  onClose: () => void; onError: (e: unknown) => void; onNotice: (message: string) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: Event) => { if (!root.current?.contains(e.target as Node)) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", onClose);
    document.addEventListener("scroll", onClose, true);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", onClose);
      document.removeEventListener("scroll", onClose, true);
    };
  }, [onClose]);
  const run = (action: FileAction, done?: string) => {
    onClose();
    void api.fileAction(sessionId, target.path, action, target.line).then((note) => { if (note) onNotice(note); else if (done) onNotice(done); }).catch(onError);
  };
  const left = Math.min(target.x, window.innerWidth - 160), top = Math.min(target.y, window.innerHeight - 130);
  return <div ref={root} className="file-menu" role="menu" aria-label={`文件：${target.path}`} data-testid="file-menu" style={{ left, top }}>
    <div className="file-menu-path" title={target.path}>{target.path}{target.line ? `:${target.line}` : ""}</div>
    <button role="menuitem" data-testid="file-menu-editor" onClick={() => run("editor")}>在编辑器中打开</button>
    <button role="menuitem" data-testid="file-menu-finder" onClick={() => run("finder")}>在{fileManager}中显示</button>
    <button role="menuitem" data-testid="file-menu-copy" onClick={() => run("copy", "已复制路径")}>复制路径</button>
  </div>;
}
