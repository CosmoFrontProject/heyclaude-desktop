import { memo, useLayoutEffect, useRef, useState } from "react";
import { ToolCard } from "./ToolCard";
import type { ToolGroup } from "./toolGroups";
import { flattenTools, operationSummary } from "./presentation";
import { renderStats } from "./renderStats";
import { useRevealed } from "./find";
import { Icon } from "./Icon";

/**
 * A finished run of calls. One call is its own row. Several fold into one summary line (“读取了 3 个文件，运行了 2 条命令 ›”)
 * like Claude Desktop; opening it shows the calls in a card that keeps the newest one in sight. Find opens a folded group
 * while one of its calls holds a match; the run still going stays open until its last call finishes.
 */
export const OperationGroup = memo(function OperationGroup({ tools, live, onError }: {
  tools: ToolGroup[]; live: boolean; onError: (error: unknown) => void;
}) {
  renderStats.operationGroups++;
  const list = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [fade, setFade] = useState(false);
  const [open, setOpen] = useState(false);
  const summary = operationSummary(tools);
  const items = flattenTools(tools);
  const revealed = useRevealed(...items.map((item) => item.id));
  // The run still going stays open so its live rows (and 终止) show; once every call is done it folds, unless opened.
  const running = live && items.some((item) => item.status === "running" || item.status === "pending" || item.status === "awaiting");
  const multiple = tools.length > 1;
  const expanded = !multiple || open || revealed || running;
  useLayoutEffect(() => {
    const el = list.current;
    if (el && following.current && multiple) {
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      setFade(el.scrollTop > 1);
    }
  }, [tools.length, expanded, multiple]);
  const rows = <div className="operation-list" ref={list} onScroll={e => {
    const el = e.currentTarget;
    following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 2;
    setFade(el.scrollTop > 1);
  }}>{tools.map(({ item, children }) =>
    <ToolCard key={item.id} item={item} showDuration={multiple} tools={children} live={live} onError={onError} presentation="history" />)}</div>;
  if (!multiple) return <section className="operation-group single" data-testid="operation-group" aria-label={summary}>{rows}</section>;
  return <section className={`operation-group multiple${expanded ? " open" : ""}${fade ? " scrolled" : ""}`} data-testid="operation-group" aria-label={summary}>
    <button type="button" className="operation-summary" aria-expanded={expanded} onClick={() => setOpen(!expanded)}>
      <span>{summary}</span><Icon name={expanded ? "down" : "right"} size={13} />
    </button>
    {expanded && <div className="operation-card">{rows}</div>}
  </section>;
});
