import { createContext, useContext, useEffect, useState } from "react";

export const ThumbnailWorkspace = createContext<{ id: string; cwd: string } | null>(null);

/** Only the existing workspace resolver can supply a relative path for a local image. */
export function ToolThumbnail({ path }: { path: string }) {
  const workspace = useContext(ThumbnailWorkspace);
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    let current = true;
    setSrc(undefined);
    if (!workspace || !(/^(?:\/|[a-z]:[\\/])/i).test(workspace.cwd) || window.location.protocol !== "file:") return;
    void window.heyclaude.resolveWorkspacePath(workspace.id, path).then(relative => {
      const parts = relative.split("/");
      if (!current || parts.some(part => !part || part === ".." || part === ".")) return;
      const absolute = [...workspace.cwd.split(/[\\/]/), ...parts].filter(Boolean).map(encodeURIComponent).join("/");
      setSrc("file:///" + absolute.replace(/^([a-z])%3A\//i, "$1:/"));
    }).catch(() => {});
    return () => { current = false; };
  }, [workspace, path]);
  return src ? <img className="tool-thumbnail" loading="lazy" alt="" src={src} onError={() => setSrc(undefined)} /> : null;
}
