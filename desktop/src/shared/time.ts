/** One local clock format for dates shown by the desktop client. */
export function formatLocalTime(at: number): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "时间无效";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getMonth() + 1}月${date.getDate()}日 周${"日一二三四五六"[date.getDay()]} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Local clock time with seconds, for when one tool call started. */
export function formatLocalClock(at: number): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "时间无效";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
