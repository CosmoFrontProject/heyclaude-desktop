import { Component, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "katex/dist/katex.min.css";
import "../../src/styles.css";
import "./styles/mobile.css";
import { takePairCode } from "./net/pairing";
import { copyWithTextarea } from "./platform/clipboard";
import { MobileApp } from "./views/MobileApp";

class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <button onClick={() => location.reload()}>出错了，点此刷新</button> : this.props.children; }
}
// 局域网 HTTP 上也让共享组件的复制按钮使用手机剪贴板回退。
if (!navigator.clipboard) Object.defineProperty(navigator, "clipboard", {
  configurable: true, value: { writeText: async (text: string) => copyWithTextarea(text) },
});

const root = createRoot(document.getElementById("root")!, { onCaughtError: () => { /* 由错误边界展示，不记录会话内容。 */ } });
let generation = 0;
function mount(code?: string) {
  root.render(<ErrorBoundary key={++generation}><MobileApp pairCode={code}/></ErrorBoundary>);
}
mount(takePairCode(location, history));
window.addEventListener("hashchange", () => {
  const code = takePairCode(location, history);
  if (code !== undefined) mount(code);
});
