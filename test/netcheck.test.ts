import { test } from "node:test";
import assert from "node:assert/strict";
import { bindingRequest, mappedAddress } from "../src/server/stun.js";
import { cachedNetcheck, checkNetwork } from "../src/server/netcheck.js";
import { resolverAddresses, sources, systemIO } from "../src/server/netcheck-io.js";
import { address, offlineIO, resolver } from "./fixtures/netcheck.js";

test("RFC 5769 vectors: encode the transaction, skip padded attributes and decode both address families", () => {
  const request = bindingRequest(Buffer.from("b7e7a701bc34d686fa87dfae", "hex"));
  assert.equal(request.toString("hex"), "000100002112a442b7e7a701bc34d686fa87dfae");
  for (const [attr, ip] of [["002000080001a147e112a643", "192.0.2.1"], ["002000140002a1470113a9faa5d3f179bc25f4b5bed2b9d9", "2001:db8:1234:5678:11:2233:4455:6677"]]) {
    const packet = Buffer.concat([request, Buffer.from("8022000161000000" + attr, "hex")]);
    packet.writeUInt16BE(0x101); packet.writeUInt16BE(packet.length - 20, 2);
    assert.deepEqual(mappedAddress(packet, request), { ip, port: 32853 });
    assert.equal(mappedAddress(packet, bindingRequest()), null);
    assert.equal(mappedAddress(packet.subarray(0, -1), request), null);
    packet.writeUInt16BE(0xffff, 30); assert.equal(mappedAddress(packet, request), null);
  }
});

test("independent observations retain source, value, success and time; lack of IPv6 is normal", async () => {
  const report = await checkNetwork(offlineIO());
  assert.equal(report.level, "一致"); assert.equal(report.summary, `出口一致：美国 · AS64496 · ${address}`);
  assert.ok(report.rows.every(row => row.ms >= 0 && row.source && row.value && row.note));
  assert.ok(report.rows.some(row => !row.ok && row.item === "IPv6 出口"));
  assert.equal(report.rows.filter(row => row.item === "DNS 出口位置").length, 1);
  assert.ok(report.rows.some(row => row.value.includes("edns0-client-subnet")));
});

test("TXT resolver IPs are distinct from ECS prefixes and unrelated strings never become lookup targets", async () => {
  const ecs = "edns0-client-subnet 192.0.2.0/24";
  assert.deepEqual(resolverAddresses([resolver, ecs, "ignore", resolver]), { ips: [resolver], ecs: [ecs] });
  assert.throws(() => resolverAddresses(["not an address"]));
  const io = offlineIO(); io.dns = async () => resolverAddresses([ecs]);
  const report = await checkNetwork(io);
  assert.equal(report.level, "提示"); assert.ok(!report.rows.some(row => row.item === "DNS 出口位置"));
});

test("TCP conflicts, resolver and IPv6 country/ASN differences, timezone and UDP differences", async () => {
  const io = offlineIO(), location = await io.geo("ipinfo.io", address, new AbortController().signal);
  const ipv6 = "2001:db8::1";
  io.ip = async url => url === sources.ipv6 ? ipv6 : address;
  for (const [target, country, asn, expected, item] of [
    [resolver, "US", "AS64497", "提示", "DNS 出口位置"], [resolver, "CN", location.asn, "警告", "DNS 出口位置"],
    [ipv6, "US", "AS64497", "警告", "IPv6 出口位置"], [ipv6, "CA", location.asn, "警告", "IPv6 出口位置"],
  ]) {
    io.geo = async (_provider, ip) => ip === target ? { ...location, country, asn } : location;
    const report = await checkNetwork(io);
    assert.equal(report.level, expected); assert.equal(report.rows.find(row => row.item === item)?.level, expected);
  }
  io.geo = async provider => ({ ...location, country: provider === "get.geojs.io" ? "CA" : "US" });
  assert.equal((await checkNetwork(io)).rows.find(row => row.item === "IPv4 出口位置")?.level, "警告");
  io.ip = async url => url === sources.tcp[1] ? resolver : address;
  assert.equal((await checkNetwork(io)).rows[0].level, "警告");
  io.stun = async () => ({ ip: "192.0.2.45", port: 4000 });
  assert.equal((await checkNetwork(io)).level, "严重");
  const local = offlineIO(); local.local = async () => ({ zone: "UTC", tz: "", lang: "C", lcAll: "", locale: "en" });
  assert.equal((await checkNetwork(local)).level, "提示");
});

test("failures and deadlines preserve other observations and cancel slow probes", async () => {
  const io = offlineIO(); let aborted = 0;
  io.stun = async (_host, _port, signal) => new Promise(() => signal.addEventListener("abort", () => aborted++));
  const ip = io.ip; io.ip = async (...args) => { if (args[0] === sources.tcp[0]) throw new Error(); return ip(...args); };
  const keepAlive = setTimeout(() => {}, 1500);
  try {
    const partial = await checkNetwork(io, 1000, 20);
    assert.ok(partial.rows.some(row => row.ok && row.item === "IPv4 出口位置"));
    assert.ok(partial.rows.some(row => !row.ok && row.note.includes("UDP 可能被丢弃")));
    assert.equal(partial.level, "提示"); assert.equal(aborted, 2);
    const expired = await checkNetwork(io, 20, 1000);
    assert.equal(aborted, 4); assert.equal(expired.rows[1].ok, true);
    assert.ok(expired.rows.some(row => row.ok && row.item === "IPv4 出口位置"));
  } finally { clearTimeout(keepAlive); }
});

test("coalesces in flight; TTL starts at completion and refreshes after 30 seconds", async () => {
  let calls = 0, clock = 0;
  const cached = cachedNetcheck(() => { calls++; return checkNetwork(offlineIO()); }, () => clock);
  const pending = cached(); clock = 2000;
  assert.equal(cached(), pending); const first = await pending;
  clock = 31999; assert.equal(await cached(), first); assert.equal(calls, 1);
  clock++; assert.notEqual(await cached(), first); assert.equal(calls, 2);
});

test("geolocation adapters extract both schemas via credential-free HTTPS without redirects", async t => {
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, "error"); assert.equal(init.headers, undefined);
    if (url === `https://ipinfo.io/${address}/json`) return Response.json({ country: "US", org: "AS64496 Example", timezone: "UTC" });
    if (url === `https://get.geojs.io/v1/ip/geo/${address}.json`) return Response.json({ country_code: "US", asn: 64496, organization_name: "Example", timezone: "UTC" });
    assert.equal(url, `https://ipapi.co/${address}/json/`);
    return Response.json({ country_code: "US", asn: "AS64496", org: "Example", timezone: "UTC" });
  });
  for (const provider of sources.geo) assert.equal((await systemIO.geo(provider, address, AbortSignal.timeout(500))).asn, "AS64496");
});

test("a failed geolocation service is backed up by the third, and a refused UDP probe is reported as such", async () => {
  const io = offlineIO();
  const base = await io.geo("ipinfo.io", address, new AbortController().signal);
  const asked: string[] = [];
  io.geo = async (provider, ip, signal) => { asked.push(provider); if (provider === "get.geojs.io") throw new Error("429"); return base; };
  io.stun = async () => { throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" }); };
  const report = await checkNetwork(io);
  assert.ok(asked.includes("ipapi.co"));
  const geoRows = report.rows.filter(row => row.item === "IPv4 出口位置");
  assert.equal(geoRows.length, 3);
  assert.ok(geoRows.every(row => row.level === "一致"));
  assert.match(geoRows.find(row => row.source.startsWith("get.geojs.io"))!.note, /已由 ipapi.co 补上/);
  for (const row of report.rows.filter(row => row.item === "UDP 出口")) assert.match(row.note, /UDP 被拒绝/);
});

test("without a failure the backup geolocation service is not asked", async () => {
  const io = offlineIO(), asked: string[] = [];
  const base = await io.geo("ipinfo.io", address, new AbortController().signal);
  io.geo = async provider => { asked.push(provider); return base; };
  await checkNetwork(io);
  assert.equal(asked.includes("ipapi.co"), false);
});
