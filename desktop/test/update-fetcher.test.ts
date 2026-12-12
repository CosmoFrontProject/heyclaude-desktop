import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import net, { type AddressInfo, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import { httpsFetcher, parseProxy } from "../src/main/update/fetcher";
import { UpdateError } from "../src/main/update/manifest";
import { download } from "../src/main/update/updater";
import { mockSource } from "./fixtures/update-fixtures";

const start = new URL("https://github.com/Team/App/releases/latest/download/release.json");
const objects = "https://objects.githubusercontent.com/one";
const assets = "https://release-assets.githubusercontent.com/two";

function mock(locations: Array<string | undefined>) {
  const requests: string[] = [];
  let closed = 0;
  const signal = new AbortController().signal;
  const fetcher = httpsFetcher({ request: async (url, receivedSignal) => {
    assert.equal(receivedSignal, signal);
    requests.push(url.href);
    const redirect = requests.length <= locations.length;
    return { status: redirect ? 302 : 200, location: locations[requests.length - 1],
      body: Readable.from([Buffer.from("ok")]), close: () => { closed++; } };
  } });
  return { requests, closed: () => closed, get: (github = true) => fetcher.get(start, signal, github) };
}

test("GitHub follows four absolute allowlisted redirects and closes each intermediate response", async () => {
  const hops = [start.href, objects, assets, objects];
  const source = mock(hops);
  const res = await source.get();
  assert.equal(res.status, 200);
  assert.deepEqual(source.requests, [start.href, ...hops]);
  assert.equal(source.closed(), 4);
  res.close();
});

test("GitHub rejects unsafe, incomplete and excessive redirects before making the next request", async () => {
  const cases: [Array<string | undefined>, RegExp][] = [
    [["https://evil.github.com/path"], /host outside/],
    [["https://objects.githubusercontent.com.evil.example/path"], /host outside/],
    [["http://github.com/path"], /requires HTTPS/],
    [["https://github.com:444/path"], /changed port/],
    [["https://user:pass@github.com/path"], /credentials/],
    [[undefined], /missing Location/],
    [["/path"], /absolute Location/],
    [["//github.com/path"], /absolute Location/],
    [[assets, objects, assets, objects, assets], /limit exceeded/],
  ];
  for (const [hops, reason] of cases) {
    const source = mock(hops);
    await assert.rejects(source.get(), (e: unknown) => e instanceof UpdateError && e.code === "net" && reason.test(e.message));
    assert.equal(source.requests.length, hops.length);
    assert.equal(source.closed(), hops.length);
  }
});

test("plain HTTPS sources do not follow redirects even when the host is github.com", async () => {
  const source = mock([objects]);
  const res = await source.get(false);
  assert.equal(res.status, 302);
  assert.deepEqual(source.requests, [start.href]);
  res.close();
});

// Issue #72 G: resumed downloads and the system proxy, against a mock source on 127.0.0.1.
const tmp = mkdtempSync(path.join(os.tmpdir(), "hc-update-fetch-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

async function resumable(body: Buffer, o: { cuts: number; ranges?: boolean; then?: number } = { cuts: 1 }) {
  const source = await mockSource();
  source.serve("files/x.zip", body, 200, { ranges: o.ranges });
  const full = source.routes.get("/hc/files/x.zip")!;
  let cuts = o.cuts, after = o.then;
  source.routes.set("/hc/files/x.zip", (res, req) => {
    if (cuts-- > 0) {
      // Headers as the real answer would have them, a third of the bytes, then the connection drops.
      const from = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? "")?.[1] ?? 0);
      const ranged = from > 0 && o.ranges !== false;
      const start = ranged ? from : 0;
      res.writeHead(ranged ? 206 : 200, { "content-length": body.length - start, ...(ranged ? { "content-range": `bytes ${start}-${body.length - 1}/${body.length}` } : {}) });
      res.write(body.subarray(start, start + Math.floor(body.length / 3)), () => setTimeout(() => res.destroy(), 20));
      return;
    }
    if (after !== undefined) { const status = after; after = undefined; res.writeHead(status); res.end(); return; }
    full(res, req);
  });
  const dataDir = mkdtempSync(path.join(tmp, "data-"));
  const deps = { source: { url: new URL(source.url), keys: [] }, dataDir, fetcher: httpsFetcher({ allowLoopbackHttp: true }) };
  const f = { name: "x.zip", size: body.length, sha256: sha(body) };
  return { source, dataDir, run: () => download(deps, 1, f, new AbortController().signal) };
}

test("issue #72 G: an interrupted download continues with a Range request in the same check", async () => {
  const body = randomBytes(600_000);
  const r = await resumable(body, { cuts: 1 });
  try {
    const file = await r.run();
    assert.ok(readFileSync(file).equals(body));
    assert.deepEqual(r.source.ranges, ["", `bytes=${Math.floor(body.length / 3)}-`]);
  } finally { await r.source.close(); }
});

test("issue #72 G: what arrived is kept for the next check; a server that ignores ranges starts over; wrong bytes are not kept", async () => {
  const body = randomBytes(600_000);
  const r = await resumable(body, { cuts: 1, then: 503 });
  try {
    await assert.rejects(r.run(), (e: unknown) => e instanceof UpdateError && e.code === "http");
    const partial = readdirSync(r.dataDir);
    assert.deepEqual(partial, [`partial-${sha(body)}.zip`]);
    const file = await r.run();
    assert.ok(readFileSync(file).equals(body));
    assert.deepEqual(r.source.ranges.slice(1), Array(2).fill(`bytes=${Math.floor(body.length / 3)}-`));
  } finally { await r.source.close(); }
  const plain = await resumable(body, { cuts: 1, ranges: false });
  try {
    assert.ok(readFileSync(await plain.run()).equals(body), "a 200 answer to a ranged request is taken from the start");
  } finally { await plain.source.close(); }
  const bad = await resumable(body, { cuts: 0 });
  try {
    const wrong = Buffer.from(body); wrong[0] ^= 1;
    bad.source.serve("files/x.zip", wrong);
    await assert.rejects(bad.run(), (e: unknown) => e instanceof UpdateError && e.code === "hash");
    assert.deepEqual(readdirSync(bad.dataDir), [], "a file with the wrong hash is deleted, not resumed");
  } finally { await bad.source.close(); }
});

test("issue #72 G: requests go through the HTTP proxy the system names (CONNECT); DIRECT and unsupported entries go direct", async () => {
  assert.deepEqual(parseProxy("PROXY proxy.example:8080"), { host: "proxy.example", port: 8080 });
  assert.deepEqual(parseProxy("SOCKS5 a:1; PROXY [::1]:3128; DIRECT"), { host: "::1", port: 3128 });
  assert.equal(parseProxy("DIRECT"), undefined);
  assert.equal(parseProxy("SOCKS5 a:1"), undefined);
  assert.equal(parseProxy("PROXY a:99999"), undefined);
  const source = await mockSource();
  source.serve("release.json", Buffer.from("hello"));
  const port = Number(new URL(source.url).port);
  const seen: string[] = [];
  let refuse = false;
  const proxy = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
  proxy.on("connect", (req: http.IncomingMessage, client: Socket, head: Buffer) => {
    seen.push(req.url ?? "");
    if (refuse) { client.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
    const up = net.connect(port, "127.0.0.1", () => { client.write("HTTP/1.1 200 Connection Established\r\n\r\n"); up.write(head); up.pipe(client); client.pipe(up); });
    up.on("error", () => client.destroy());
    client.on("error", () => up.destroy());
  });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  const proxyPort = (proxy.address() as AddressInfo).port;
  const read = async (decision: string) => {
    const fetcher = httpsFetcher({ allowLoopbackHttp: true, resolveProxy: async () => decision });
    const res = await fetcher.get(new URL(source.url + "release.json"), new AbortController().signal);
    const parts: Buffer[] = [];
    for await (const chunk of res.body) parts.push(chunk);
    res.close();
    return Buffer.concat(parts).toString();
  };
  try {
    assert.equal(await read(`SOCKS5 127.0.0.1:1; PROXY 127.0.0.1:${proxyPort}`), "hello");
    assert.deepEqual(seen, [`127.0.0.1:${port}`]);
    assert.equal(await read("DIRECT"), "hello");
    assert.equal(seen.length, 1, "DIRECT does not use the proxy");
    refuse = true;
    await assert.rejects(read(`PROXY 127.0.0.1:${proxyPort}`), (e: unknown) => e instanceof UpdateError && e.code === "net" && /CONNECT with HTTP 403/.test(e.message));
  } finally {
    await source.close();
    proxy.closeAllConnections();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
  }
});
