import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ErrorBoundary } from "../src/renderer/src/ErrorBoundary";

test("issue #72 D: a render failure shows a message and sends the window back to the start page", (t) => {
  t.mock.method(console, "error", () => {});
  let crashes = 0;
  const boundary = new ErrorBoundary({ children: null, onCrash: () => { crashes++; } });
  assert.deepEqual(ErrorBoundary.getDerivedStateFromError(), { failed: true });
  boundary.componentDidCatch();
  assert.equal(crashes, 1);
  boundary.state = { failed: true };
  const html = renderToStaticMarkup(boundary.render() as never);
  assert.match(html, /role="alert"/);
  assert.match(html, /重新加载/);
  // Without an error the children render as they are.
  assert.equal(renderToStaticMarkup(createElement(ErrorBoundary, null, createElement("p", null, "正常"))), "<p>正常</p>");
});
