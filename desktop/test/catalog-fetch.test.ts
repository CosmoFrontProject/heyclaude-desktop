import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fetchCatalog } from "../src/main/remote/catalog";

async function server(handler: http.RequestListener) {
  const s = http.createServer(handler);
  await new Promise<void>(r => s.listen(0, "127.0.0.1", r));
  return { url: `ws://127.0.0.1:${(s.address() as AddressInfo).port}`, close: () => new Promise(r => s.close(r)) };
}
const none = { commands: [], models: [] };

test("the start page lists come from GET /catalog with the server token, cleaned again on this side", async () => {
  const seen: string[] = [];
  const s = await server((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    if (req.headers.authorization !== "Bearer t0k") { res.writeHead(401).end(); return; }
    res.end(JSON.stringify({ commands: [{ name: "compact", description: "a\nb" }, { name: "../evil" }],
      models: [{ id: "claude-opus-5-5", name: "Opus", efforts: ["max", "nope"] }, { id: "bad id", name: "x" }] }));
  });
  try {
    assert.deepEqual(await fetchCatalog(s.url, "t0k"), { commands: [{ name: "compact", description: "a b" }], models: [{ id: "claude-opus-5-5", name: "Opus", efforts: ["max"] }] });
    assert.deepEqual(await fetchCatalog(s.url, "wrong"), none);
    assert.deepEqual(seen, ["GET /catalog Bearer t0k", "GET /catalog Bearer wrong"], "a refusal is not retried on /commands");
  } finally { await s.close(); }
});

test("a 0.4.0 server (only /commands) gives the commands; older servers, broken, oversized or slow answers and non-loopback URLs give nothing", async () => {
  let mode = "commands-only";
  const s = await server((req, res) => {
    if (mode === "commands-only") { if (req.url === "/commands") res.end(JSON.stringify({ commands: [{ name: "init" }] })); else res.writeHead(404).end(); }
    else if (mode === "404") res.writeHead(404).end('{"error":"not_found"}');
    else if (mode === "junk") res.end("{not json");
    else if (mode === "huge") res.end(JSON.stringify({ commands: [{ name: "x", description: "y".repeat(300 * 1024) }] }));
    // "slow": never answers
  });
  try {
    assert.deepEqual(await fetchCatalog(s.url, "t"), { commands: [{ name: "init" }], models: [] });
    mode = "404"; assert.deepEqual(await fetchCatalog(s.url, "t"), none);
    mode = "junk"; assert.deepEqual(await fetchCatalog(s.url, "t"), none);
    mode = "huge"; assert.deepEqual(await fetchCatalog(s.url, "t"), none);
    mode = "slow"; assert.deepEqual(await fetchCatalog(s.url, "t", 50), none);
    assert.deepEqual(await fetchCatalog("ws://example.com:80", "t"), none);
    assert.deepEqual(await fetchCatalog("wss://127.0.0.1:1", "t"), none);
  } finally { await s.close(); }
});
