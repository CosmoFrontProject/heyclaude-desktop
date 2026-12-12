import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ErrorBoundary } from "./ErrorBoundary";
// Formulas: KaTeX's stylesheet and fonts ship with the app (the fonts are read only when a formula uses them).
import "katex/dist/katex.min.css";
import "./styles.css";

// Issue #72 D: going back to the start page also stops the next launch from reopening the conversation that failed.
createRoot(document.getElementById("root")!).render(
  <ErrorBoundary onCrash={() => { void window.heyclaude.showStart().catch(() => {}); }}><App /></ErrorBoundary>,
);
