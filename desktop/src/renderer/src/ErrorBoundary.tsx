import { Component, type ReactNode } from "react";

/**
 * Issue #72 D: a render error (for example one saved conversation the window cannot draw) used to leave a blank
 * window, and automatic resume reopened the same conversation at every start. Now the window shows a short message;
 * onCrash tells the main process to go back to the start page, which also forgets the conversation to resume.
 */
export class ErrorBoundary extends Component<{ children: ReactNode; onCrash?: () => void }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } { return { failed: true }; }

  componentDidCatch(): void {
    // Only that something failed reaches the console; the error can quote conversation text.
    console.error("heyClaude: the window failed to render");
    try { this.props.onCrash?.(); } catch { /* the reload below still works */ }
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="render-failure" role="alert">
        <p>界面出错了，没能显示这个页面。会话和记录都还在。</p>
        <button type="button" onClick={() => location.reload()}>重新加载</button>
      </div>
    );
  }
}
