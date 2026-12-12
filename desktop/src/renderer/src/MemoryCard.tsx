import { useState } from "react";
import { memoryLowText } from "../../../../src/wire";
import type { MemoryRequirement } from "../../../../src/protocol";
import type { SessionMeta } from "../../shared/types";

export function MemoryCard({ numbers, sessions, onClose, onRetry, onError }: {
  numbers: MemoryRequirement; sessions: SessionMeta[];
  onClose(id: string): Promise<void>; onRetry(): Promise<void>; onError(error: unknown): void;
}) {
  const [pending, setPending] = useState(false);
  async function run(action: () => Promise<void>) {
    setPending(true);
    try { await action(); } catch (error) { onError(error); } finally { setPending(false); }
  }
  return <section className="memory-card" role="region" aria-label="服务器内存不足">
    <p>{memoryLowText(numbers)}</p>
    <ul>{sessions.filter(s => s.online).map(s => {
      const state = s.needsInput ? "等你确认" : s.running ? "运行中" : s.background ? "有后台任务" : "空闲";
      return <li key={s.id}><span>{s.title}</span><small>{state}</small>
        {state === "空闲" && <button className="secondary" disabled={pending} onClick={() => void run(() => onClose(s.id))}>关闭</button>}
      </li>;
    })}</ul>
    <button className="secondary" disabled={pending} onClick={() => void run(onRetry)}>重试</button>
  </section>;
}
