import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { RequestBody } from "../src/main/plugins/request-body";
import { MessageBudget } from "../src/main/plugins/budget.js";
import test from "node:test";
import assert from "node:assert/strict";
import { PluginNetwork, type Transport, type Outbound } from "../src/main/plugins/network";

const plugin = { id: "fixture", permissions: ["net:example.com", "net:claude.ai"] };
function setup(fetch: Transport = async () => new Response("好"), addresses = ["93.184.216.34"], now?: () => number) {
  let lookups = 0;
  const sent: Outbound[] = [];
  const logs: unknown[][] = [];
  const api = new PluginNetwork(options => { sent.push(options); return fetch(options); }, async () => {
    lookups++; return addresses.map(address => ({ address }));
  }, now);
  function request(fields: Record<string, unknown> = {}, owner = plugin) {
    return api.request(owner, { id: "r", url: "https://example.com", ...fields }, new AbortController().signal, (...meta) => logs.push(meta));
  }
  return { request, sent, logs, lookups: () => lookups };
}
test("地址、方法、请求头和请求体不通过时不发请求", async () => {
  const f = setup();
  for (const url of ["https://other.test", "http://example.com", "https://example.com:8443",
    "https://user:password@example.com", "https://a.example.com", "https://127.0.0.1", "https://claude.ai", "https://[::1]"]) {
    assert.ok((await f.request({ url })).error, url);
  }
  for (const input of [{ method: "PUT" }, { method: "get" }, { headers: { cookie: "x" } }, { headers: { Host: "local" } },
    { headers: { accept: "a\r\nb" } }, { headers: { accept: 5 } }, { headers: [] }, { body: "x" }, { method: "POST", body: 0 },
    { method: "POST", body: "é".repeat(32769) }]) assert.ok((await f.request(input)).error);
  assert.equal(f.sent.length, 0);
  assert.equal(f.lookups(), 0);
});

test("内网、混合解析、回环、链路本地和空 DNS 答案全部拒绝", async () => {
  for (const answers of [[], ["127.0.0.1"], ["10.0.0.1"], ["93.184.216.34", "fe80::1"], ["169.254.1.1"], ["::ffff:127.0.0.1"], ["198.18.0.1", "10.0.0.1"]]) {
    const f = setup(undefined, answers);
    assert.ok((await f.request()).error, JSON.stringify(answers));
    assert.equal(f.sent.length, 0);
  }
});
// Same rule as web_fetch (2026-11-25, isFakeIp): behind Clash/Surge-style fake-IP proxies every name resolves into
// 198.18.0.0/15 and the proxy connects by name. Refusing it made plugin networking fail on such computers.
test("域名解析到代理的假 IP 段时放行，并固定连接这个地址", async () => {
  const f = setup(undefined, ["198.18.0.105"]);
  const r = await f.request();
  assert.ok("status" in r && r.status === 200);
  assert.equal(f.sent[0].address, "198.18.0.105");
});
test("固定首次检查的地址，允许 HTTPS POST、64 KiB 字符串与三种请求头", async () => {
  const f = setup();
  const body = "é".repeat(32768);
  const r = await f.request({ url: "https://example.com:443/private?q=hidden", method: "POST", body,
    headers: { Accept: "text/plain", "content-type": "text/plain", Authorization: "fixture" } });
  assert.ok("status" in r);
  assert.equal(r.status, 200);
  assert.equal(r.body, "好");
  assert.equal(f.lookups(), 1);
  assert.equal(f.sent[0].address, "93.184.216.34");
  assert.equal(f.sent[0].method, "POST");
  assert.equal(f.sent[0].body, body);
  assert.deepEqual(f.logs, [["example.com", 200, 3]]);
});
test("重定向只回状态和位置，拒绝二进制，文本按字节截断", async () => {
  const redirect = setup(async () => new Response(null, { status: 302, headers: { Location: "https://other.test", "set-cookie": "x" } }));
  const r = await redirect.request();
  assert.ok("status" in r);
  assert.equal(r.status, 302);
  assert.deepEqual(r.headers, { location: "https://other.test" });
  assert.equal(redirect.sent.length, 1);
  for (const response of [new Response("x", { headers: { "Content-Type": "application/octet-stream" } }),
    new Response(new Uint8Array([255]), { headers: { "Content-Type": "text/plain" } })]) {
    assert.ok((await setup(async () => response).request()).error);
  }
  const huge = setup(async () => new Response("a".repeat(1024 ** 2 - 1) + "好"));
  const clipped = await huge.request();
  assert.ok("status" in clipped);
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.bytes, 1024 ** 2);
  assert.equal(clipped.body?.length, 1024 ** 2 - 1);
});
test("每个插件独立的每分钟滑动配额，重启 Worker 不能重置", async () => {
  let now = 1000;
  const f = setup(undefined, undefined, () => now);
  for (let i = 0; i < 30; i++) assert.ok("status" in await f.request());
  assert.ok((await f.request()).error);
  assert.ok("status" in await f.request({}, { ...plugin, id: "second" }));
  now += 60000;
  assert.ok("status" in await f.request());
});

test("Worker 垫片的 64 KiB POST 可以通过两层消息限额并按端口重组", async () => {
  const script = readFileSync(new URL("../src/main/plugins/worker-shim.js", import.meta.url), "utf8");
  const f = setup();
  const frames: string[] = [];
  const self = { postMessage: (frame: string) => frames.push(frame), addEventListener() {} };
  const send = runInNewContext(script + "\nself.heyclaude.send", { self, TextEncoder });
  // Exercise JSON escaping and a surrogate pair at the first chunk boundary.
  const body = "\0".repeat(1999) + "🌿" + "x".repeat(65536 - 2003);
  send({ type: "net.fetch", id: "big", url: "https://example.com", method: "POST", body });
  const pending = new RequestBody(), budget = new MessageBudget();
  assert.ok(frames.length > 1 && frames.length < 50);
  for (const frame of frames) {
    assert.equal(budget.check(frame, 0), undefined);
    const m = JSON.parse(frame);
    if (m.type === "net.body") pending.append(m.piece, m.first);
    else {
      assert.equal(m.chunkedBody, true);
      assert.equal((await f.request({ ...m, body: pending.take() })).error, undefined);
    }
  }
  assert.equal(f.sent[0].body, body);
  assert.throws(() => pending.take());
  pending.append("a".repeat(65536), true);
  assert.throws(() => pending.append("x", false));
  assert.throws(() => pending.take());
});

test("15 秒截止时间也覆盖未完成的 DNS，超时后不发请求", async t => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) => { assert.equal(ms, 15000); return controller.signal; });
  let resolveDns!: (answers: { address: string }[]) => void;
  let sent = 0;
  const api = new PluginNetwork(async () => { sent++; return new Response("x"); }, () => new Promise(resolve => { resolveDns = resolve; }));
  const pending = api.request(plugin, { id: 1, url: "https://example.com" }, new AbortController().signal, () => {});
  controller.abort();
  assert.ok((await pending).error);
  resolveDns([{ address: "93.184.216.34" }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent, 0);
});
