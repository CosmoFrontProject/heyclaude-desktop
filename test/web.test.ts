import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { isPrivateIp, checkUrl, htmlToText, fetchPage, pinnedLookup } from "../src/client/web.js";
import { WEB_MAX_BYTES } from "../src/limits.js";
import { MAX_RESULT_CHARS, MAX_RESULT_BYTES } from "../src/client/result-budget.js";

test("private and reserved addresses are recognised", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1"])
    assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])
    assert.equal(isPrivateIp(ip), false, ip);
});

test("checkUrl flags local names and bad schemes without network access", async () => {
  for (const u of ["http://localhost:3000", "http://127.0.0.1/", "http://[::1]:8080/", "http://printer.local/", "http://intranet/", "http://192.168.0.10/admin"])
    assert.equal((await checkUrl(u)).privateNet, true, u);
  assert.equal((await checkUrl("file:///etc/passwd")).ok, false);
  assert.equal((await checkUrl("ftp://example.com")).ok, false);
  assert.equal((await checkUrl("https://user:pw@example.com")).ok, false);
});

test("htmlToText keeps structure and drops scripts", () => {
  const t = htmlToText(`<html><head><title>T &amp; U</title><script>evil()</script></head><body>
    <nav>menu</nav><h1>Hello</h1><p>One <a href="/x">link</a>.</p><ul><li>a</li><li>b</li></ul>
    <pre><code>x = 1\ny = 2</code></pre><footer>foot</footer></body></html>`, "https://ex.com/page");
  assert.match(t, /^# T & U/);
  assert.match(t, /# Hello/);
  assert.match(t, /\[link\]\(https:\/\/ex\.com\/x\)/);
  assert.match(t, /- a\n- b/);
  assert.match(t, /```\nx = 1\ny = 2\n```/);
  assert.doesNotMatch(t, /evil|menu|foot/);
});

test("fetchPage refuses a redirect into localhost unless allowed", async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === "/secret") { res.writeHead(200, { "content-type": "text/plain" }); res.end("internal data"); return; }
    res.writeHead(302, { location: "/secret" }); res.end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as any).port;
  try {
    const denied = await fetchPage(`http://127.0.0.1:${port}/start`);
    assert.equal(denied.isError, true);
    assert.match(denied.text, /Refused/);
    const allowed = await fetchPage(`http://127.0.0.1:${port}/start`, { allowPrivate: true });
    assert.equal(allowed.isError, undefined);
    assert.match(allowed.text, /internal data/);
    assert.match(allowed.text, /URL: http:\/\/127\.0\.0\.1:\d+\/secret/);
  } finally { srv.close(); }
});

test("fetchPage clamps max_chars, reserves result notes, and respects UTF-8 byte boundaries", async () => {
  const pages = ["x".repeat(100_000), "中文😀".repeat(20_000), "a".repeat(999) + "😀tail"];
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end(pages[Number(req.url?.slice(1))]);
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  try {
    for (let i = 0; i < pages.length; i++) {
      const result = await fetchPage(`http://127.0.0.1:${port}/${i}`, { allowPrivate: true, maxChars: i === 2 ? 1000 : 100_000 });
      assert.equal(result.isError, undefined);
      assert.ok(result.text.length <= MAX_RESULT_CHARS);
      assert.ok(Buffer.byteLength(result.text) <= MAX_RESULT_BYTES);
      const counts = result.text.match(/^\[Web page text truncated: showing the first (\d+) of (\d+) characters\./);
      assert.ok(counts, "one page-specific truncation note, without another outer truncation");
      const displayedBody = result.text.slice(result.text.indexOf("\n\n") + 2);
      assert.equal(Number(counts[1]), displayedBody.length, "the note counts exactly the returned body");
      assert.equal(Number(counts[2]), pages[i].length);
      assert.equal(displayedBody, pages[i].slice(0, displayedBody.length));
      assert.doesNotMatch(result.text, /\[Result truncated:/);
      assert.match(result.text, /Use bash/);
      assert.doesNotMatch(Buffer.from(result.text).toString("utf8"), /\uFFFD/);
      if (i === 2) assert.ok(result.text.endsWith("a".repeat(999)), "never split the final surrogate pair");
    }
  } finally {
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

// A single transport chunk must not bypass the shared response-body ceiling.
test("fetchPage caps a large response chunk at the byte limit and announces missing body bytes", async () => {
  const body = `<script>${"a".repeat(WEB_MAX_BYTES)}</script><p>OUTSIDE_BODY_LIMIT</p>`;
  const srv = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(body); });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  try {
    const result = await fetchPage(`http://127.0.0.1:${(srv.address() as { port: number }).port}/large`, { allowPrivate: true });
    assert.equal(result.isError, undefined);
    assert.match(result.text, new RegExp(`Web response body truncated at ${WEB_MAX_BYTES} bytes`));
    assert.doesNotMatch(result.text, /OUTSIDE_BODY_LIMIT/);
    assert.ok(result.text.length <= MAX_RESULT_CHARS);
    assert.ok(Buffer.byteLength(result.text) <= MAX_RESULT_BYTES);
  } finally { srv.closeAllConnections(); srv.close(); }
});

// Issue #67: the private-network rule held only for dotted IPv4 and for the first of two DNS answers.
test("issue #67: IPv4 embedded in IPv6 is judged as that IPv4 address, whatever the notation", async () => {
  const internal = ["::ffff:7f00:1", "::ffff:127.0.0.1", "::ffff:c0a8:101", "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:7f00:1", "::ffff:0:7f00:1",
    "64:ff9b::7f00:1", "64:ff9b::10.0.0.1", "64:ff9b:1::1", "2002:7f00:1::", "2002:c0a8:101::1",
    "::7f00:1", "fec0::1", "feff::1", "fc00::1", "100::1", "2001:db8::1", "fe80::1%en0"];
  for (const ip of internal) assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ["::ffff:808:808", "64:ff9b::808:808", "2002:808:808::1", "2606:4700:4700::1111", "2a00:1450:4001::200e", "2001::1"]) assert.equal(isPrivateIp(ip), false, ip);
  for (const host of ["[::ffff:127.0.0.1]", "[::ffff:c0a8:101]", "[::ffff:a9fe:a9fe]", "[64:ff9b::7f00:1]", "[fec0::1]", "[2002:7f00:1::]"]) {
    const check = await checkUrl(`http://${host}/`);
    assert.equal(check.ok, false, host);
    assert.equal(check.privateNet, true, host);
  }
});

test("issue #67: a mapped loopback literal, directly or by redirect, is refused without approval", async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === "/secret") { res.writeHead(200, { "content-type": "text/plain" }); res.end("internal data"); return; }
    res.writeHead(302, { location: `http://[::ffff:127.0.0.1]:${(srv.address() as { port: number }).port}/secret` }); res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  try {
    const direct = await fetchPage(`http://[::ffff:127.0.0.1]:${port}/secret`);
    assert.equal(direct.isError, true);
    assert.match(direct.text, /Refused/);
    // A public-looking start that redirects to the mapped form is refused at the hop, before any request to it.
    const hop = await checkUrl(`http://[::ffff:127.0.0.1]:${port}/secret`);
    assert.equal(hop.privateNet, true);
    const approved = await fetchPage(`http://127.0.0.1:${port}/start`, { allowPrivate: true });
    assert.match(approved.text, /internal data/, "with approval the redirect to the mapped loopback is followed");
  } finally { srv.closeAllConnections(); srv.close(); }
});

test("issue #67: the connection uses the address the lookup checked, so a rebinding name cannot reach loopback", async () => {
  const answers = [[{ address: "93.184.216.34", family: 4 }], [{ address: "127.0.0.1", family: 4 }]];
  let calls = 0;
  const fake = ((_host: string, _options: unknown, callback: (error: Error | null, addresses: unknown) => void) => {
    callback(null, answers[Math.min(calls++, 1)]);
  }) as unknown as typeof import("node:dns").lookup;
  const lookup = pinnedLookup(false, fake);
  const ask = () => new Promise<{ error: NodeJS.ErrnoException | null; address?: unknown }>((resolve) =>
    lookup("rebind.example", { all: false }, (error, address) => resolve({ error, address })));
  assert.deepEqual(await ask(), { error: null, address: "93.184.216.34" });
  const second = await ask();
  assert.equal(second.error?.code, "EPRIVATE", "the private answer is refused at connect time, not handed to the socket");
  const approved = pinnedLookup(true, fake);
  const allowed = await new Promise<unknown>((resolve) => approved("rebind.example", { all: true }, (_e, addresses) => resolve(addresses)));
  assert.deepEqual(allowed, [{ address: "127.0.0.1", family: 4 }]);
});

test("fetchPage decodes gzip, deflate and brotli bodies", async () => {
  const zlib = await import("node:zlib");
  const encoders: Record<string, (b: Buffer) => Buffer> = { gzip: zlib.gzipSync, deflate: zlib.deflateSync, br: zlib.brotliCompressSync };
  const srv = http.createServer((req, res) => {
    const encoding = req.url!.slice(1);
    res.writeHead(200, { "content-type": "text/plain", "content-encoding": encoding });
    res.end(encoders[encoding](Buffer.from("compressed page body")));
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  try {
    for (const encoding of Object.keys(encoders)) {
      const result = await fetchPage(`http://127.0.0.1:${port}/${encoding}`, { allowPrivate: true });
      assert.equal(result.isError, undefined, encoding);
      assert.match(result.text, /compressed page body/, encoding);
    }
  } finally { srv.closeAllConnections(); srv.close(); }
});

test("issue #72 C: an approval for one private host does not open redirects to other private hosts", async () => {
  const srv = http.createServer((req, res) => {
    const port = (srv.address() as { port: number }).port;
    if (req.url === "/secret") { res.writeHead(200, { "content-type": "text/plain" }); res.end("internal data"); return; }
    if (req.url === "/same") { res.writeHead(302, { location: `http://127.0.0.1:${port}/secret` }); res.end(); return; }
    res.writeHead(302, { location: `http://localhost:${port}/secret` }); res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  try {
    const other = await fetchPage(`http://127.0.0.1:${port}/start`, { allowPrivate: "127.0.0.1" });
    assert.equal(other.isError, true);
    assert.match(other.text, /Refused to fetch http:\/\/localhost/);
    const same = await fetchPage(`http://127.0.0.1:${port}/same`, { allowPrivate: "127.0.0.1" });
    assert.match(same.text, /internal data/);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test("fake-IP proxies (2026-11-25): a name answered in 198.18.0.0/15 is not this computer's network; the range written as an IP still is", async () => {
  const { isFakeIp } = await import("../src/client/web.js");
  for (const ip of ["198.18.0.44", "198.19.255.254"]) { assert.equal(isFakeIp(ip), true, ip); assert.equal(isPrivateIp(ip), true, ip); }
  for (const ip of ["198.17.0.1", "198.20.0.1", "192.168.1.1", "::ffff:198.18.0.1"]) assert.equal(isFakeIp(ip), false, ip);
  const answer = (address: string) => async () => [{ address }];
  // checkUrl: the proxy's answer passes; a real private answer and the literal range are still private.
  assert.deepEqual(await checkUrl("https://huggingface.co/models", answer("198.18.0.44")), { ok: true });
  assert.equal((await checkUrl("https://intranet.example.com/", answer("192.168.1.10"))).privateNet, true);
  assert.equal((await checkUrl("https://meta.example.com/", answer("169.254.169.254"))).privateNet, true);
  assert.equal((await checkUrl("http://198.18.0.44/")).privateNet, true, "typed as an IP it is still private");
  // A name answered with both a fake IP and a real private address is private.
  assert.equal((await checkUrl("https://mixed.example.com/", async () => [{ address: "198.18.0.9" }, { address: "10.0.0.5" }])).privateNet, true);
  // pinnedLookup: the connection may use the proxy's address without private-network approval.
  const fake = ((_host: string, _options: unknown, callback: (error: Error | null, addresses: unknown) => void) => {
    callback(null, [{ address: "198.18.0.44", family: 4 }]);
  }) as unknown as typeof import("node:dns").lookup;
  const connected = await new Promise<{ error: NodeJS.ErrnoException | null; address?: unknown }>((resolve) =>
    pinnedLookup(false, fake)("huggingface.co", { all: false }, (error, address) => resolve({ error, address })));
  assert.deepEqual(connected, { error: null, address: "198.18.0.44" });
});
