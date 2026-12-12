import { useState } from "react";
import type { SessionSnapshot } from "../../../../shared/mobile-protocol";
export function SavedBar({ snapshot, resume, onError }: { snapshot: SessionSnapshot; resume(): Promise<unknown>; onError(e: unknown): void }) {
  const [busy, setBusy] = useState(false);
  return <div className="saved-bar"><span>{snapshot.resumable === undefined ? "正在检查…" : snapshot.resumable ? "已保存的会话" : snapshot.notResumableReason ?? "此记录只能查看"}</span>
    {snapshot.resumable && <button className="primary" disabled={busy} onClick={() => {
      setBusy(true); void resume().catch(onError).finally(() => setBusy(false));
    }}>{busy ? "正在继续…" : "继续"}</button>}</div>;
}
