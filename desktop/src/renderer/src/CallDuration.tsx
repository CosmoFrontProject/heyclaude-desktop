import { useEffect, useState } from "react";
import type { ToolItem } from "../../shared/types";
import { duration } from "./presentation";

export function useClock(interval?: number) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!interval) return;
    const timer = setInterval(() => tick(n => n + 1), interval);
    return () => clearInterval(timer);
  }, [interval]);
  return Date.now();
}

export function Elapsed({ start, end, running, approximate }: { start?: number; end?: number; running?: boolean; approximate?: boolean }) {
  const now = useClock(running && start !== undefined ? 1000 : undefined);
  const until = running ? now : end;
  if (start === undefined || until === undefined || until < start) return null;
  return <span className="call-duration" title={running ? "已运行" : "用时"}>{approximate ? "约 " : ""}{duration(until - start)}</span>;
}

export function CallDuration({ item, live, visible }: { item: ToolItem; live: boolean; visible: boolean }) {
  const running = live && item.status === "running" && item.endedAt === undefined;
  return running || visible ? <Elapsed start={item.startedAt} end={item.endedAt} running={running} /> : null;
}
