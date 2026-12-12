import { useEffect, useState } from "react";
import type { SessionView } from "../../shared/types";
import { cacheExpiryText } from "./cache-stats";

export function CacheExpiry({ view, lastTurn, ttl, price, onNew, onError }: {
  view: SessionView; lastTurn?: { id: string; at?: number }; ttl: number; price?: number;
  onNew: () => void; onError: (e: unknown) => void;
}) {
  // Keep the dismissal for this turn when the user switches conversations and comes back.
  const storageKey = JSON.stringify(["cache-expiry", view.meta?.connectionId, view.meta?.id]);
  const storage = typeof sessionStorage === "undefined" ? undefined : sessionStorage;
  const [dismissedTurn, setDismissedTurn] = useState(() => storage?.getItem(storageKey));
  const dismissed = !!lastTurn && dismissedTurn === lastTurn.id;
  const [, tick] = useState(0);
  const tokens = view.aux?.context?.usedTokens;
  const active = view.live && !view.archive && view.status === "ready" && lastTurn?.at !== undefined && (tokens ?? 0) >= 50_000 && !dismissed;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => tick(n => n + 1), 30_000);
    return () => clearInterval(timer);
  }, [active]);
  const text = cacheExpiryText({ now: Date.now(), lastTurnAt: lastTurn?.at, tokens, ttl, price,
    live: view.live, archive: view.archive, status: view.status, dismissed });
  if (!text || !lastTurn) return null;
  return <div className="cache-expiry" role="status">
    <span>{text}</span>
    {view.aux?.canCompact && view.aux.queueAhead === undefined && <button onClick={() => void window.heyclaude.compact().catch(onError)}>压缩上下文</button>}
    <button onClick={onNew}>新对话</button>
    <button aria-label="关闭缓存提醒" onClick={() => { setDismissedTurn(lastTurn.id); storage?.setItem(storageKey, lastTurn.id); }}>×</button>
  </div>;
}
