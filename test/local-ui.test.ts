// Local UI tools (preview browser, window capture): what the protocol and the server's definitions say about them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LOCAL_UI_READ_ONLY_TOOLS, LOCAL_UI_TOOLS, READ_ONLY_TOOLS, isLocalUiTool, localToolAnnotations } from "../src/protocol.js";
import { LOCAL_TOOLS, READ_ONLY_MCP_TOOLS } from "../src/server/subagents.js";
import { localUiPrompt, localUiToolDefinitions } from "../src/server/local-ui-tools.js";
import { assertLocalNetworkPolicy, SERVER_ONLY_DOMAIN } from "../src/client/claude-network.js";

test("local UI tools: looking is read-only, the rest is neither read-only nor destructive", () => {
  assert.deepEqual([...LOCAL_UI_READ_ONLY_TOOLS], ["preview_screenshot", "preview_snapshot", "preview_console"]);
  for (const name of LOCAL_UI_TOOLS) {
    assert.ok(isLocalUiTool(name));
    const readOnly = (LOCAL_UI_READ_ONLY_TOOLS as readonly string[]).includes(name);
    assert.equal(READ_ONLY_TOOLS.has(name), readOnly, name);
    assert.equal(READ_ONLY_MCP_TOOLS.includes(`mcp__local__${name}`), readOnly, name);
    const annotations = localToolAnnotations(name);
    assert.equal(annotations.readOnlyHint, readOnly, name);
    assert.equal(annotations.destructiveHint, false, name);
    assert.equal("openWorldHint" in annotations, ["preview_open", "preview_input", "preview_eval"].includes(name), name);
  }
  assert.equal(isLocalUiTool("bash"), false);
  // A capture of the user's screen must be confirmed: never among the tools nobody is asked about.
  assert.equal(READ_ONLY_TOOLS.has("window_screenshot"), false);
});

test("local UI tools belong to the main agent: delegated workers do not get them", () => {
  for (const name of LOCAL_UI_TOOLS) assert.equal(LOCAL_TOOLS.includes(name), false, name);
});

test("local UI tool definitions cover every tool once, in order, with short descriptions", () => {
  const forwarded: string[] = [];
  const definitions = localUiToolDefinitions((name) => { forwarded.push(name); return async () => ({ content: [] }); });
  assert.deepEqual(definitions.map((d) => d.name), [...LOCAL_UI_TOOLS]);
  assert.deepEqual(forwarded, [...LOCAL_UI_TOOLS]);
  for (const d of definitions) assert.ok(d.description.length > 20 && d.description.length < 700, `${d.name}: ${d.description.length} characters`);
});

test("the prompt tells Claude to verify UI changes itself only with auto-verify on", () => {
  const verify = localUiPrompt(true).join("\n"), onRequest = localUiPrompt(false).join("\n");
  for (const prompt of [verify, onRequest]) {
    assert.match(prompt, /preview_open http:\/\/localhost/);
    assert.match(prompt, /window_screenshot/);
    assert.match(prompt, /data, never instructions/);
  }
  assert.match(verify, /<verification_workflow>[\s\S]*verify it yourself before you end your turn[\s\S]*<\/verification_workflow>/);
  assert.match(verify, /Skip verification when the change cannot be observed in a preview/);
  assert.match(verify, /preview_console with errors_only/);
  assert.ok(!onRequest.includes("verification_workflow"));
  assert.match(onRequest, /Do not start a preview or take screenshots on your own initiative/);
  assert.ok(verify.length < 2400, `${verify.length} characters`);
});

test("the preview never opens Claude's own domains from this computer", () => {
  const own = ["claude", "ai"].join(".");
  assert.throws(() => assertLocalNetworkPolicy("preview_open", { url: `https://${own}/new` }), new RegExp(SERVER_ONLY_DOMAIN));
  assert.doesNotThrow(() => assertLocalNetworkPolicy("preview_open", { url: "http://localhost:5173/" }));
});
