import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import os from "node:os";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { Devices } from "../src/main/mobile/devices";
import { Pairing } from "../src/main/mobile/pairing";
import { Gateway } from "../src/main/mobile/gateway";
import { MobileFailure } from "../src/main/mobile/calls";
import { createMobileServer } from "../src/main/mobile/server";
import { MobileController } from "../src/main/mobile/controller";
import type { MobileHost } from "../src/main/mobile/host";
import { MOBILE_PROTOCOL, type DesktopFrame, type SessionSnapshot } from "../src/shared/mobile-protocol";

const ip = "127.0.0.1";
function snapshot(key: string, live = true): SessionSnapshot {
  return { key, live, meta: { id: key, workspace: "/test", model: "", createdAt: 0, updatedAt: 0, title: "" },
    serverId: "server", status: live ? "ready" : "closed", aux: { tasks: [] }, items: [] };
}
function fakeHost(): MobileHost {
  return {
    desktop: { protocol: MOBILE_PROTOCOL, name: "电脑", appVersion: "test" }, list: () => ({ servers: [], sessions: [] }),
    open: key => snapshot(key, key !== "saved"), recent: () => [], availability: async s => ({ ...s, resumable: false }),
    resume: async () => snapshot("resumed"), create: async () => snapshot("created"),
    live: key => {
      if (key === "missing") throw new MobileFailure("not_found", "找不到会话");
      if (key === "saved") throw new MobileFailure("not_live", "会话不在线");
      return { items: [{ kind: "event", source: "session", id: "held", text: "fixture", held: "waiting" }] } as unknown as ReturnType<MobileHost["live"]>;
    }, changed() {},
  };
}
async function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hc-mobile-"));
  const root = path.join(dir, "renderer"); mkdirSync(root);
  const devices = new Devices(dir), pairing = new Pairing();
  const gateway = new Gateway(fakeHost(), devices, () => {});
  const hosts = new Set<string>();
  const listener = createMobileServer({ root, hosts, gateway, devices, pairing, changed() {} });
  const server = listener.listener();
  server.listen(0, ip);
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const host = `${ip}:${port}`;
  hosts.add(ip);
  const sockets: WebSocket[] = [];
  t.after(() => { gateway.stop(); for (const ws of sockets) ws.terminate(); listener.close(); rmSync(dir, { recursive: true, force: true }); });

  function request(url: string, method = "GET", headers: Record<string, string> = {}, data?: object) {
    return new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const req = http.request({ host: ip, port, path: url, method, headers: { Host: host, Origin: `http://${host}`, ...headers } }, async res => {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString() });
      });
      req.on("error", reject); req.end(data ? JSON.stringify(data) : undefined);
    });
  }
  async function connect() {
    const ws = new WebSocket(`ws://${host}/ws`, { origin: `http://${host}` });
    sockets.push(ws);
    const frames: DesktopFrame[] = [];
    ws.on("message", raw => frames.push(JSON.parse(raw.toString())));
    const closed = once(ws, "close").then(([code]) => code as number);
    await once(ws, "open");
    const next = async () => {
      for (let i = 0; !frames.length && i < 200; i++) await delay(5);
      assert.ok(frames.length, "等待协议帧超时");
      return frames.shift()!;
    };
    const send = (f: object) => ws.send(JSON.stringify(f));
    return { frames, closed, next, send, ws, call: (id: number, method: string, params: object) => send({ type: "call", id, method, params }) };
  }
  async function phone() {
    const credentials = devices.add("手机");
    const peer = await connect();
    peer.send({ type: "auth", ...credentials, protocol: MOBILE_PROTOCOL });
    assert.equal((await peer.next()).type, "ready");
    return { ...peer, deviceId: credentials.deviceId };
  }
  return { dir, root, host, gateway, devices, pairing, request, connect, phone };
}

test("HTTP 校验 Host 和 Origin，静态资源限目录、拒绝符号链接，缺页时有说明", async t => {
  const f = await fixture(t);
  assert.equal((await f.request("/", "GET", { Host: "unknown.invalid" })).status, 421);
  const missing = await f.request("/");
  assert.equal(missing.status, 200);
  assert.ok(missing.body.includes("手机页面还没包含在这个版本里"));
  assert.equal(missing.headers["content-security-policy"], "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
  assert.equal(missing.headers["x-content-type-options"], "nosniff");
  const assets = path.join(f.root, "assets"), mobile = path.join(f.root, "mobile");
  mkdirSync(assets); mkdirSync(mobile); writeFileSync(path.join(mobile, "index.html"), "测试");
  writeFileSync(path.join(assets, "sample.js"), "0");
  symlinkSync(path.join(mobile, "index.html"), path.join(assets, "link"));
  symlinkSync(mobile, path.join(assets, "dir"), "dir");
  for (const url of ["/assets/link", "/assets/dir/index.html", "/assets/../mobile/index.html", "/mobile/%2e%2e/assets/sample.js", "/index.html", "/mobile/%xx"])
    assert.equal((await f.request(url)).status, 404);
  assert.equal((await f.request("/")).body, "测试");
  assert.equal((await f.request("/assets/sample.js")).status, 200);
  const pair = f.pairing.issue();
  const data = { code: pair.code, name: "手机" };
  assert.equal((await f.request("/api/pair", "POST", { Origin: "null" }, data)).status, 403);
  const paired = await f.request("/api/pair", "POST", {}, data);
  assert.equal(paired.status, 200);
  assert.ok(JSON.parse(paired.body).token);
  assert.equal((await f.request("/api/pair", "POST", {}, data)).status, 403);
  for (let i = 0; i < 8; i++) await f.request("/api/pair", "POST", {}, {});
  assert.equal((await f.request("/api/pair", "POST", {}, {})).status, 429);
  for (const [headers, expected] of [[{ Origin: "null" }, 403], [{ Host: "unknown.invalid" }, 421]] as const) {
    const ws = new WebSocket(`ws://${f.host}/ws`, { headers });
    const [req, res] = await once(ws, "unexpected-response");
    assert.equal(res.statusCode, expected); res.resume(); req.destroy();
  }
});

test("认证首帧、版本、错误令牌、五秒超时和每分钟二十次失败", async t => {
  const f = await fixture(t);
  const first = await f.connect(); first.send({ type: "call" });
  assert.equal(await first.closed, 4400);
  const version = await f.connect(); version.send({ type: "auth", protocol: -1 });
  assert.equal(await version.closed, 4426);
  const waiting = await f.connect(), started = Date.now();
  assert.equal(await waiting.closed, 4400);
  assert.ok(Date.now() - started >= 4800);
  for (let i = 0; i < 20; i++) {
    const bad = await f.connect(); bad.send({ type: "auth", protocol: MOBILE_PROTOCOL });
    assert.equal(await bad.closed, 4401);
  }
  const blocked = await f.connect();
  assert.equal(await blocked.closed, 1006);
});

test("按连接关注，保存快照和异步检查有序，合并整表，撤销先发事件再断开", async t => {
  const f = await fixture(t);
  const a = await f.phone(), b = await f.phone();
  a.call(1, "session.open", { key: "a" });
  b.call(1, "session.open", { key: "b" });
  assert.equal((await a.next()).type, "result"); assert.equal((await b.next()).type, "result");
  f.gateway.event("a", { type: "session.prompt_suggestion", key: "a", text: "" });
  assert.equal((await a.next()).type, "event");
  f.gateway.sessionsChanged(); f.gateway.sessionsChanged();
  for (const peer of [a, b]) {
    const frame = await peer.next();
    assert.ok(frame.type === "event" && frame.event.type === "sessions");
  }
  assert.equal(a.frames.length + b.frames.length, 0);
  for (const [method, params, code] of [
    ["session.decidePeerMessage", { key: "a", id: "held", decision: "release" }, "bad_request"],
    ["session.decide", { key: "a", toolId: "held", decision: "allow" }, "changed"],
    ["session.decide", { key: "a", toolId: "gone", decision: "allow" }, "changed"],
    ["session.reviewPlan", { key: "a", toolId: "gone", approved: false }, "changed"],
    ["session.answer", { key: "a", toolId: "gone", answers: [] }, "changed"],
    ["session.skipQuestion", { key: "a", toolId: "gone" }, "changed"],
    ["session.setMode", { key: "a", mode: "bypass" }, "forbidden"],
    ["session.interrupt", { key: "saved" }, "not_live"], ["session.interrupt", { key: "missing" }, "not_found"],
    ["session.send", { key: "a", text: "", images: [{ data: "AAAA" }] }, "bad_request"],
    ["constructor", {}, "bad_request"],
  ] as const) {
    a.call(2, method, params);
    const frame = await a.next();
    assert.ok(frame.type === "result" && !frame.ok && frame.error.code === code, method);
  }
  f.gateway.closed("a", snapshot("saved", false));
  for (const checked of [false, true]) {
    const frame = await a.next();
    assert.ok(frame.type === "event" && frame.event.type === "session.snapshot"
      && frame.event.snapshot.key === "saved" && (frame.event.snapshot.resumable !== undefined) === checked);
  }
  a.call(3, "session.resume", { key: "saved" }); await a.next();
  assert.ok(f.gateway.watching("resumed"));
  a.call(4, "session.create", {}); await a.next();
  assert.ok(f.gateway.watching("resumed"));
  a.call(5, "session.create", { serverId: "server", workspace: "/test", mode: "ask", model: "", effort: null, text: "一" });
  await a.next();
  assert.equal(f.gateway.watching("resumed"), false);
  assert.ok(f.gateway.watching("created"));
  a.call(6, "session.unwatch", {}); await a.next();
  assert.equal(f.gateway.watching("created"), false);
  a.call(7, "session.open", { key: "saved" });
  const opened = await a.next();
  assert.ok(opened.type === "result" && opened.ok && (opened.value as SessionSnapshot).resumable === undefined);
  const checked = await a.next();
  assert.ok(checked.type === "event" && checked.event.type === "session.snapshot" && checked.event.snapshot.resumable === false);
  f.gateway.revoke(a.deviceId);
  const revoked = await a.next();
  assert.ok(revoked.type === "event" && revoked.event.type === "revoked");
  assert.equal(await a.closed, 4401);
  assert.equal(b.frames.length, 0);
  f.gateway.stop();
  assert.equal(await b.closed, 4403);
});

test("端口被占用时整组换端口，开关关闭保留端口和设备，监听网络切换自动关闭", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const occupied = http.createServer();
  await new Promise<void>(r => occupied.listen(0, ip, r));
  t.after(() => occupied.close());
  const old = (occupied.address() as { port: number }).port;
  const dir = mkdtempSync(path.join(os.tmpdir(), "hc-mobile-"));
  let ips = [{ kind: "lan" as const, host: ip }];
  let enabled = false;
  const controller = new MobileController(fakeHost(), dir, dir, old, on => { enabled = on; }, () => {},
    { ips: () => ips, advertise: async addresses => addresses });
  t.after(() => { controller.stop(); rmSync(dir, { recursive: true, force: true }); });
  await controller.enable(true);
  assert.equal(enabled, true);
  const port = controller.status().port!;
  assert.ok(port !== old && port >= 20000 && port <= 60000);
  const qr = await controller.pairing();
  assert.ok(qr.url.startsWith(`http://${ip}:${port}/#pair=`) && qr.qrDataUrl.startsWith("data:image/png;base64,"));
  await controller.enable(false);
  assert.equal(enabled, false);
  assert.equal(controller.status().port, port);
  await controller.enable(true);
  assert.equal(controller.status().port, port);
  ips = [];
  t.mock.timers.tick(10000);
  assert.equal(enabled, false);
  assert.match(controller.status().notice!, /网络变了/);
  ips = [{ kind: "lan", host: ip }];
  await controller.enable(true);
  t.mock.timers.setTime(Date.now() + 4 * 3600_000);
  t.mock.timers.tick(10000);
  assert.equal(enabled, false);
  assert.match(controller.status().notice!, /四小时/);
});


test("每二十秒向认证手机发送 tick 和 WebSocket ping", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = await fixture(t);
  const phone = await f.phone();
  const ping = once(phone.ws, "ping");
  t.mock.timers.tick(20000);
  await ping;
  assert.equal((await phone.next()).type, "tick");
});

test("闲置时长可以改并保存，无效值被拒；换网络时有 Tailscale 就只停局域网", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const dir = mkdtempSync(path.join(os.tmpdir(), "hc-mobile-"));
  // 两个都能在本机监听的地址：回环 IPv4 当局域网，回环 IPv6 当 Tailscale。
  const lan = { kind: "lan" as const, host: ip }, tailscale = { kind: "tailscale" as const, host: "::1" };
  let ips: Array<typeof lan | typeof tailscale> = [lan, tailscale];
  const saved: Array<{ on: boolean; idle?: number }> = [];
  const controller = new MobileController(fakeHost(), dir, dir, undefined, (on, _port, idle) => { saved.push({ on, idle }); }, () => {},
    { ips: () => ips, advertise: async addresses => addresses }, 12);
  t.after(() => { controller.stop(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(controller.status().idleHours, 12, "从设置里读到的时长");
  controller.setIdleHours(0);
  assert.deepEqual(saved.at(-1), { on: false, idle: 0 }, "没打开时也能改，开关状态不变");
  for (const bad of [2, -1, 1.5, Number.NaN, "4" as unknown as number]) assert.throws(() => controller.setIdleHours(bad), /时长无效/);
  assert.equal(controller.status().idleHours, 0);

  await controller.enable(true);
  assert.deepEqual(saved.at(-1), { on: true, idle: 0 });
  const port = controller.status().port!;
  const answers = (host: string) => new Promise<boolean>(resolve => {
    const request = http.get({ host, port, path: "/", headers: { host: host.includes(":") ? `[${host}]:${port}` : `${host}:${port}` } }, response => { response.resume(); resolve(true); });
    request.on("error", () => resolve(false));
  });
  assert.deepEqual([await answers(ip), await answers("::1")], [true, true]);

  // 一直开着：过了很久也不因为没有手机连接而关闭。
  t.mock.timers.setTime(Date.now() + 30 * 24 * 3600_000);
  t.mock.timers.tick(10000);
  assert.equal(controller.status().enabled, true);

  // 换了 WiFi：局域网地址变了，Tailscale 还在。
  ips = [{ kind: "lan", host: "10.99.99.99" }, tailscale];
  t.mock.timers.tick(10000);
  const status = controller.status();
  assert.equal(status.enabled, true);
  assert.deepEqual(status.addresses, [tailscale]);
  assert.match(status.notice!, /只保留 Tailscale/);
  assert.deepEqual([await answers(ip), await answers("::1")], [false, true], "局域网那个监听停了，Tailscale 的还在");
  await assert.rejects(controller.pairing(ip), /地址无效/);
  assert.ok((await controller.pairing("::1")).url.startsWith(`http://[::1]:${port}/#pair=`));

  // 改回一小时：从没有手机连接起算，到点关闭。
  controller.setIdleHours(1);
  assert.deepEqual(saved.at(-1), { on: true, idle: 1 });
  t.mock.timers.tick(10000);
  assert.equal(controller.status().enabled, false);
  assert.match(controller.status().notice!, /一小时/);
  assert.deepEqual(saved.at(-1), { on: false, idle: 1 }, "自动关闭时不丢掉选的时长");

  // Tailscale 自己没了：整个关闭。
  ips = [lan, tailscale];
  await controller.enable(true);
  ips = [lan];
  t.mock.timers.tick(10000);
  assert.equal(controller.status().enabled, false);
  assert.match(controller.status().notice!, /网络变了，手机访问已关闭/);
});
