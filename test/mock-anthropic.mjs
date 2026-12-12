// Minimal mock of POST /v1/messages for testing tool forwarding without a real key.
// First turn: calls mcp__local__glob, then mcp__local__bash. After both results: final text echoing them.
import http from "node:http";

const PORT = Number(process.env.MOCK_PORT ?? 8788);
const sse = (res, events) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [type, data] of events) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.end();
};
const start = { message: { id: "msg_mock", type: "message", role: "assistant", model: "mock", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } };

function toolUse(name, input) {
  return [["message_start", start],
    ["content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${Date.now()}`, name, input: {} } }],
    ["content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }],
    ["content_block_stop", { index: 0 }],
    ["message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } }],
    ["message_stop", {}]];
}
function text(t) {
  return [["message_start", start],
    ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { index: 0, delta: { type: "text_delta", text: t } }],
    ["content_block_stop", { index: 0 }],
    ["message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
    ["message_stop", {}]];
}

http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (!req.url.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ input_tokens: 1 }));
    }
    const b = JSON.parse(body || "{}");
    const hasTools = (b.tools ?? []).some((t) => t.name === "mcp__local__glob");
    const results = (b.messages ?? []).flatMap((m) => Array.isArray(m.content) ? m.content.filter((c) => c.type === "tool_result") : []);
    const flat = (c) => typeof c === "string" ? c : (c ?? []).map((x) => x.text ?? "").join("");
    let events;
    if (!hasTools) events = text("ok");
    else if (results.length === 0) events = toolUse("mcp__local__glob", { pattern: "*.ts" });
    else if (results.length === 1) events = toolUse("mcp__local__bash", { command: "echo from-client && uname -s" });
    else events = text(`MOCK DONE. glob=${JSON.stringify(flat(results[0].content))} bash=${JSON.stringify(flat(results[1].content))}`);
    console.log(`${req.method} ${req.url} tools=${hasTools} results=${results.length}`);
    if (b.stream) return sse(res, events);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...start.message, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }));
  });
}).listen(PORT, "127.0.0.1", () => console.log(`mock on ${PORT}`));
