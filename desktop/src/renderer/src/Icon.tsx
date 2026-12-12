const paths = {
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6",
  filter: "M3 5h18M6 12h12m-9 7h6",
  archive: "M3 4h18v4H3zM5 8v12h14V8m-9 4h4",
  branch: "M5 6v9a3 3 0 1 0 2 0V9c2 4 4 6 9 6m4 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM8 4a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
  tasks: "M8 5h12M8 12h12M8 19h12M3.5 5h.1M3.5 12h.1M3.5 19h.1",
  changes: "M5 2.5h14a2 2 0 0 1 2 2v15a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-15a2 2 0 0 1 2-2ZM9 9h6m-3-3v6m-4 4h8",
  folder: "M2 6a2 2 0 0 1 2-2h5l3 4h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z",
  more: "M4 12h.2m7.8 0h.2m7.8 0h.2",
  down: "m7 10 5 5 5-5",
  right: "m10 7 5 5-5 5",
  plus: "M12 4v16M4 12h16",
  send: "M20 6v6a2 2 0 0 1-2 2H4m5-5-5 5 5 5",
  stop: "M7 7h10v10H7z",
  info: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 11v5m0-9v.1",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 6v6l4 2",
  settings: "m9 3 1-2h4l1 2 2 1 2-.2 2 3-1 2v3l1 2-2 3-2-.2-2 1-1 3h-4l-1-3-2-1-2 .2-2-3 1-2v-3l-1-2 2-3 2 .2Zm6 8a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z",
  check: "m5 12 4 4L19 6",
  update: "M12 3v12m-5-5 5 5 5-5M5 21h14",
  play: "m7 4 13 8-13 8z",
  edit: "m4 16 11-11 4 4L8 20l-5 1zM13 7l4 4",
  trash: "M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  copy: "M8 8h12v13H8zM16 5V3H4v14h1",
  terminal: "M3 4h18v16H3zM7 9l3 3-3 3m6 0h4",
};
export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill={name === "stop" ? "currentColor" : "none"}
    stroke="currentColor" strokeWidth={name === "more" ? 3.5 : 1.65} strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

export function QueueClock({ ahead, sidebar = false }: { ahead: number; sidebar?: boolean }) {
  const label = ahead ? `排队中，前面还有 ${ahead} 个` : "排队中，下一个就轮到";
  return <span role="img" title={label} aria-label={label} className={sidebar ? "session-dot queue-clock" : "queue-clock"}>
    <Icon name="clock" size={sidebar ? 7 : 16} />
  </span>;
}
