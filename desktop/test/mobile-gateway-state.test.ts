import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { listeningAddresses, authority } from "../src/main/mobile/addresses";
import { Devices } from "../src/main/mobile/devices";
import { Pairing, MinuteLimit } from "../src/main/mobile/pairing";
import { AutoClose } from "../src/main/mobile/controller";
import { readStoredSettings } from "../src/main/settings-state";

test("只选局域网和 Tailscale 地址，忽略网桥、回环、链路本地和代理网卡", () => {
  const iface = (...addresses: string[]) => addresses.map(address => ({
    address, internal: false, family: address.includes(":") ? "IPv6" : "IPv4", netmask: "", mac: "", cidr: null, scopeid: 0,
  } as os.NetworkInterfaceInfo));
  const selected = listeningAddresses({
    en0: iface("192.168.1.2", "10.0.0.1", "172.16.0.1", "172.31.255.254", "172.32.1.1", "198.18.0.1",
      "198.19.1.1", "100.63.1.1", "100.128.0.1", "127.0.0.1", "169.254.1.1", "8.8.8.8", "fe80::1", "::1", "2001:db8::1", "fc00::1"),
    utun0: iface("10.1.1.1", "fd01::1", "100.64.0.1", "100.127.255.254", "fd7a:115c:a1e0::2"),
    docker0: iface("172.17.0.1"), vmnet8: iface("192.168.9.2"), "br-0": iface("172.18.0.1"),
    veth12: iface("10.1.0.3"), bridge100: iface("192.168.64.1"), en1: iface("10.0.0.1"),
    lo0: [{ ...iface("10.2.0.1")[0], internal: true }],
  });
  assert.deepEqual(selected.map(a => a.host).sort(), ["10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.1.2", "fc00::1",
    "100.64.0.1", "100.127.255.254", "fd7a:115c:a1e0::2"].sort());
  assert.equal(selected.filter(a => a.kind === "tailscale").length, 3);
  assert.equal(authority("fc00::1", 24000), "[fc00::1]:24000");
});

test("配对码有效两分钟，只能用一次，刷新作废前一个；滑动窗口限流", () => {
  let now = 100;
  const pairing = new Pairing(() => now);
  assert.equal(pairing.consume(undefined), false);
  const first = pairing.issue();
  assert.equal(Buffer.from(first.code, "base64url").length, 16);
  const second = pairing.issue();
  assert.equal(pairing.consume(first.code), false);
  assert.equal(pairing.consume(second.code), true);
  assert.equal(pairing.consume(second.code), false);
  const third = pairing.issue();
  now += 120000;
  assert.equal(pairing.consume(third.code), false);
  for (const size of [10, 20]) {
    const limit = new MinuteLimit(size, () => now);
    for (let i = 0; i < size; i++) assert.equal(limit.take(), true);
    now += 59999;
    assert.equal(limit.take(), false);
    now++;
    assert.equal(limit.take(), true);
  }
});

test("设备只存哈希，重新打开后仍能验证、记录最近连接并撤销", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "hc-mobile-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let devices = new Devices(root);
  const { deviceId, token } = devices.add("测试设备");
  assert.equal(Buffer.from(token, "base64url").length, 32);
  assert.equal(devices.authenticate(deviceId, token, "127.0.0.1"), true);
  assert.equal(devices.authenticate(deviceId, "x".repeat(43), ""), false);
  const file = path.join(root, "mobile-devices.json");
  const raw = readFileSync(file, "utf8");
  assert.ok(!raw.includes(token));
  assert.deepEqual(Object.keys(JSON.parse(raw)[0]).sort(), ["deviceId", "name", "tokenHash", "createdAt", "lastSeenAt", "lastAddress"].sort());
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  devices = new Devices(root);
  assert.equal(devices.list()[0].lastAddress, "127.0.0.1");
  assert.ok(!("tokenHash" in devices.list()[0]));
  devices.revoke(deviceId);
  assert.equal(new Devices(root).authenticate(deviceId, token, ""), false);
});

test("监听地址有变化立即关闭；闲置从最后一个认证连接离开时开始算", () => {
  let now = 0;
  let ips = [{ kind: "lan" as const, host: "10.0.0.1" }, { kind: "lan" as const, host: "10.0.0.2" }];
  const monitor = new AutoClose(() => ips, ips, () => now);
  ips = ips.toReversed();
  now = 4 * 3600_000 - 1;
  assert.equal(monitor.reason(), undefined);
  monitor.count(1);
  now *= 3;
  assert.equal(monitor.reason(), undefined);
  monitor.count(0);
  now += 4 * 3600_000 - 1;
  monitor.count(0);
  assert.equal(monitor.reason(), undefined);
  now++;
  assert.match(monitor.reason()!, /四小时/);
  ips.pop();
  assert.match(monitor.reason()!, /网络变了/);
});

test("闲置多久自动关闭可选：一小时、默认四小时、七天，选“一直开着”就不因闲置关闭", () => {
  let now = 0, hours = 1;
  const ips = [{ kind: "lan" as const, host: "10.0.0.1" }];
  const monitor = new AutoClose(() => ips, ips, () => now, () => hours);
  now = 3600_000 - 1;
  assert.equal(monitor.reason(), undefined);
  now = 3600_000;
  assert.match(monitor.reason()!, /已有一小时没有手机连接/);
  hours = 168;
  assert.equal(monitor.reason(), undefined, "改长之后立即生效");
  now = 168 * 3600_000;
  assert.match(monitor.reason()!, /已有7 天没有手机连接/);
  hours = 0;
  now = 10 * 365 * 24 * 3600_000;
  assert.equal(monitor.reason(), undefined, "一直开着");
  // 没传时长时是原来的四小时。
  const byDefault = new AutoClose(() => ips, ips, () => now);
  now += 4 * 3600_000;
  assert.match(byDefault.reason()!, /四小时/);
});

test("换了网络：有 Tailscale 地址时只停局域网（报告一次），Tailscale 地址变了或没有 Tailscale 才关闭", () => {
  const tailscale = { kind: "tailscale" as const, host: "100.64.0.1" };
  let ips: Array<{ kind: "lan" | "tailscale"; host: string }> = [{ kind: "lan", host: "192.168.1.2" }, tailscale];
  const monitor = new AutoClose(() => ips, ips, () => 0, () => 0);
  assert.equal(monitor.lanChanged(), false);
  ips = [{ kind: "lan", host: "10.20.30.40" }, tailscale]; // 到了另一个 WiFi
  assert.equal(monitor.reason(), undefined, "Tailscale 还在，不关闭");
  assert.equal(monitor.lanChanged(), true);
  assert.equal(monitor.lanChanged(), false, "只报告一次");
  ips = [tailscale]; // 之后局域网再怎么变都不管
  assert.equal(monitor.reason(), undefined);
  assert.equal(monitor.lanChanged(), false);
  ips = [{ kind: "tailscale", host: "100.64.0.9" }];
  assert.match(monitor.reason()!, /网络变了/);
  ips = [];
  assert.match(monitor.reason()!, /网络变了/, "Tailscale 关掉了");
  // 只有局域网地址时和以前一样：一变就关。
  let lanOnly = [{ kind: "lan" as const, host: "192.168.1.2" }];
  const plain = new AutoClose(() => lanOnly, lanOnly, () => 0, () => 0);
  lanOnly = [{ kind: "lan", host: "192.168.1.3" }];
  assert.equal(plain.lanChanged(), false);
  assert.match(plain.reason()!, /网络变了/);
});

test("设置文件里的闲置时长只认给出的几档，别的值回到默认（不会变成一直开着）", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hc-mobile-setting-"));
  try {
    const file = path.join(dir, "settings.json");
    for (const [stored, expected] of [[1, 1], [4, 4], [168, 168], [0, 0], [2, undefined], [-1, undefined], ["0", undefined], [null, undefined], [1e9, undefined]] as const) {
      writeFileSync(file, JSON.stringify({ mode: "ask", mobile: { enabled: true, port: 23456, idleHours: stored } }));
      assert.deepEqual(readStoredSettings(file).mobile, { enabled: true, port: 23456, ...(expected === undefined ? {} : { idleHours: expected }) }, JSON.stringify(stored));
    }
    writeFileSync(file, JSON.stringify({ mode: "ask", mobile: { enabled: false } }));
    assert.deepEqual(readStoredSettings(file).mobile, { enabled: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
