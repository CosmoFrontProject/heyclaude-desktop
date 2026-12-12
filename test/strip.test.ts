import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { startStripProxy, stripBetaFields } from "../src/server/strip-betas.js";

test("beta-only body fields are removed, everything else kept", () => {
  const j: any = {
    model: "m", max_tokens: 10, stream: true, context_management: { edits: [] },
    thinking: { type: "adaptive", display: "updates" }, output_config: { effort: "medium" },
    messages: [{ role: "user", content: "hi" }, { role: "system", content: [{ type: "text", text: "env" }], output_config: { effort: "medium" } }],
    tools: [{ name: "t", input_schema: {}, defer_loading: true }],
  };
  const removed = stripBetaFields(j);
  assert.deepEqual(removed.sort(), ["context_management", "messages[].output_config", "thinking.display"]);
  assert.deepEqual(j.thinking, { type: "adaptive" });
  assert.deepEqual(j.output_config, { effort: "medium" }, "top-level effort is GA and stays");
  assert.equal(j.messages[1].role, "system");
  assert.equal("output_config" in j.messages[1], false);
  assert.equal(j.tools[0].defer_loading, true, "defer_loading works without a beta and stays");
  const display: any = { thinking: { type: "adaptive", display: "summarized" } };
  assert.deepEqual(stripBetaFields(display), []);
});

test("proxy drops the beta header and ?beta, keeps the key, streams the response", async () => {
  let seen: { url?: string; headers?: http.IncomingHttpHeaders; body?: any } = {};
  const upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    seen = { url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("event: a\ndata: 1\n\n");
    setTimeout(() => { res.write("event: b\ndata: 2\n\n"); res.end(); }, 150);
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const proxy = await startStripProxy(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}/`);
  try {
    const t0 = Date.now();
    const r = await fetch(`${proxy.url}/v1/messages?beta=true`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-version": "2023-06-01", "anthropic-beta": "claude-code-20250219,effort-2025-11-24" },
      body: JSON.stringify({ model: "m", max_tokens: 1, messages: [], context_management: {}, thinking: { type: "adaptive", display: "updates" } }),
    });
    const reader = r.body!.getReader();
    const first = await reader.read();
    const firstAt = Date.now() - t0;
    let rest = ""; for (;;) { const x = await reader.read(); if (x.done) break; rest += new TextDecoder().decode(x.value); }
    assert.equal(r.status, 200);
    assert.match(new TextDecoder().decode(first.value), /data: 1/);
    assert.ok(firstAt < 140, `first event arrives before the upstream finishes (${firstAt}ms)`);
    assert.match(rest, /data: 2/);
    assert.equal(seen.url, "/v1/messages");
    assert.equal(seen.headers!["anthropic-beta"], undefined);
    assert.equal(seen.headers!["x-api-key"], "sk-test");
    assert.equal(seen.headers!["anthropic-version"], "2023-06-01");
    assert.equal("context_management" in seen.body, false);
    assert.deepEqual(seen.body.thinking, { type: "adaptive" });
  } finally { proxy.close(); upstream.close(); }
});
