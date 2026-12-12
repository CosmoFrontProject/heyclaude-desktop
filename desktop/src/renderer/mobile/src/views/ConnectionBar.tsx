import { useEffect, useState } from "react";
import type { Connection } from "../net/client";

export function ConnectionBar({ conn, retry }: { conn: Connection; retry(): void }) {
  const [hide, setHide] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    setHide(false); setElapsed(0);
    if (conn.kind === "connected") {
      const t = setTimeout(() => setHide(true), 1600);
      return () => clearTimeout(t);
    }
    if (conn.kind === "reconnecting") {
      const start = Date.now();
      const t = setInterval(() => setElapsed(Date.now() - start), 250);
      return () => clearInterval(t);
    }
  }, [conn]);
  if (conn.kind === "unpaired" || conn.kind === "unauthorized" || conn.kind === "connected" && hide) return null;
  const lost = conn.kind === "reconnecting" || conn.kind === "disabled";
  return <aside className={'phone-connection ' + (lost ? 'lost' : '')} role="status">
    <span>{conn.kind === "disabled" ? "电脑上关掉了手机访问" : conn.kind === "reconnecting" ?
      `重连中，${Math.max(1, Math.ceil((conn.inMs - elapsed) / 1000))} 秒后重试。电脑可能睡眠了或不在同一网络` :
      conn.kind === "connected" ? "已连接" : "连接中…"}</span>{lost && <button onClick={retry}>立即重试</button>}</aside>;
}
