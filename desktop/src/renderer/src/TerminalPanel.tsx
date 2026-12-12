// The embedded terminal panel under the conversation: the user's own shell in this conversation's folder.
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { start, stop, terminalFor } from "./terminal-store";
import { setVisible, subscribe } from "./terminal-visibility";

const HEIGHT_KEY = "heyclaude.terminalHeight";
const MIN_HEIGHT = 120;
const savedHeight = () => { const n = Number(localStorage.getItem(HEIGHT_KEY)); return Number.isFinite(n) && n >= MIN_HEIGHT ? n : 260; };

export default function TerminalPanel({ sessionId, onError }: { sessionId: string; onError: (e: unknown) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(savedHeight);
  const instance = terminalFor(sessionId);
  const cwd = useSyncExternalStore(subscribe, () => instance.cwd);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.appendChild(instance.host);
    if (!instance.term.element) instance.term.open(instance.host);
    const refit = () => { try { instance.fit.fit(); } catch { /* not laid out yet */ } };
    refit();
    void start(instance).catch(onError);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(refit) : undefined;
    observer?.observe(el);
    return () => { observer?.disconnect(); if (instance.host.parentElement === el) el.removeChild(instance.host); };
  }, [instance, onError]);
  // Dragging the top edge changes the height; it is remembered for the next panel.
  const drag = (e: React.PointerEvent) => {
    const startY = e.clientY, startHeight = height;
    const move = (ev: PointerEvent) => setHeight(Math.max(MIN_HEIGHT, Math.min(window.innerHeight - 200, startHeight + startY - ev.clientY)));
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); setHeight((h) => { localStorage.setItem(HEIGHT_KEY, String(h)); return h; }); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return <section className="terminal-panel" data-testid="terminal-panel" style={{ height }} aria-label="终端">
    <div className="terminal-resize" onPointerDown={drag} role="separator" aria-orientation="horizontal" aria-label="调整终端高度" />
    <div className="terminal-bar">
      <span className="terminal-title">终端</span>
      {/* rtl so a long path is cut at its start; the path itself is isolated, so its slashes stay where they are. */}
      {cwd && <span className="terminal-cwd" title={cwd}><bdi>{cwd}</bdi></span>}
      <button className="link" data-testid="terminal-stop" title="结束这个终端里的 shell" onClick={() => void stop(instance).catch(onError)}>结束</button>
      <button className="icon-button terminal-hide" data-testid="terminal-hide" title="隐藏终端（shell 继续运行）" aria-label="隐藏终端" onClick={() => setVisible(sessionId, false)}>×</button>
    </div>
    <div className="terminal-box" ref={box} />
  </section>;
}
