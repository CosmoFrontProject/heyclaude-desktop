import { randomInt } from "node:crypto";
import QRCode from "qrcode";
import { MOBILE_IDLE_DEFAULT, validMobileIdleHours, type MobileAddress, type MobileStatus } from "../../shared/types";
import { advertisedAddresses, authority, localAddresses } from "./addresses";
import { Devices } from "./devices";
import { Pairing } from "./pairing";
import { Gateway } from "./gateway";
import type { MobileHost } from "./host";
import { createMobileServer } from "./server";

const IDLE_LABEL: Record<number, string> = { 1: "一小时", 4: "四小时", 12: "12 小时", 24: "24 小时", 168: "7 天" };

/**
 * Why phone access should turn itself off now, if it should: no phone has been connected for the chosen time
 * (idleHours 0 is "一直开着": never), or the computer is on another network.
 *
 * Another network (2026-12-09): Tailscale addresses do not depend on the network the computer is on and their traffic
 * is encrypted, so a change of the LAN addresses alone only ends the LAN part (lanChanged, reported once; the caller
 * stops serving those addresses) and phone access goes on over Tailscale. Without a Tailscale address, or when the
 * Tailscale addresses themselves change, it turns off as before.
 */
export class AutoClose {
  private emptySince?: number;
  private tailscale: string;
  private lan: string;
  private lanDropped = false;
  constructor(private ips: () => MobileAddress[], initial: MobileAddress[], private now = Date.now, private idleHours: () => number = () => MOBILE_IDLE_DEFAULT) {
    this.tailscale = this.signature(initial, true);
    this.lan = this.signature(initial, false);
    this.emptySince = now();
  }
  private signature(ips: MobileAddress[], tailscale: boolean) { return ips.filter(ip => (ip.kind === "tailscale") === tailscale).map(ip => ip.host).sort().join(","); }
  count(connected: number) {
    if (connected) this.emptySince = undefined;
    else this.emptySince ??= this.now();
  }
  lanChanged(): boolean {
    if (this.lanDropped || !this.tailscale) return false;
    const current = this.ips();
    if (this.signature(current, true) !== this.tailscale || this.signature(current, false) === this.lan) return false;
    this.lanDropped = true;
    return true;
  }
  reason() {
    const current = this.ips();
    if (this.signature(current, true) !== this.tailscale) return "网络变了，手机访问已关闭";
    if (!this.tailscale && this.signature(current, false) !== this.lan) return "网络变了，手机访问已关闭";
    const hours = this.idleHours();
    if (hours > 0 && this.emptySince !== undefined && this.now() - this.emptySince >= hours * 3600_000) return `已有${IDLE_LABEL[hours] ?? ` ${hours} 小时`}没有手机连接，手机访问已关闭`;
  }
}

export class MobileController {
  private addresses: MobileAddress[] = [];
  private http?: ReturnType<typeof createMobileServer>;
  /** The listeners of the running gateway by the kind of address they are bound to, and the Host names it answers to. */
  private listeners: Array<{ kind: MobileAddress["kind"]; host: string; server: ReturnType<ReturnType<typeof createMobileServer>["listener"]> }> = [];
  private hosts?: Set<string>;
  private devices: Devices;
  private codes = new Pairing();
  private monitor?: AutoClose;
  private timer?: NodeJS.Timeout;
  private notice?: string;
  private generation = 0;
  gateway?: Gateway;
  constructor(private host: MobileHost, directory: string, private root: string, private port: number | undefined,
    private persist: (enabled: boolean, port?: number, idleHours?: number) => void, private notify: (status: MobileStatus) => void,
    private network = { ips: localAddresses, advertise: advertisedAddresses }, private idleHours: number = MOBILE_IDLE_DEFAULT) {
    this.devices = new Devices(directory);
    if (!validMobileIdleHours(this.idleHours)) this.idleHours = MOBILE_IDLE_DEFAULT;
  }
  status(): MobileStatus {
    return { enabled: !!this.monitor, addresses: this.addresses, port: this.port, devices: this.devices.list(),
      connected: this.gateway?.connected ?? 0, notice: this.notice, idleHours: this.idleHours };
  }
  /** How long phone access stays on with no phone connected (one of MOBILE_IDLE_HOURS). Takes effect at once. */
  setIdleHours(hours: number) {
    if (!validMobileIdleHours(hours)) throw new Error("时长无效");
    if (hours === this.idleHours) return;
    const previous = this.idleHours;
    this.idleHours = hours;
    try { this.persist(!!this.monitor, this.port, hours); }
    catch (error) { this.idleHours = previous; throw error; }
    this.changed();
  }
  private changed = () => {
    const status = this.status();
    this.monitor?.count(status.connected);
    this.notify(status);
  };
  stop() {
    ++this.generation;
    clearInterval(this.timer);
    this.monitor = undefined;
    this.codes.clear();
    this.gateway?.stop();
    this.gateway = undefined;
    this.http?.close();
    this.http = undefined;
    this.listeners = [];
    this.hosts = undefined;
    this.addresses = [];
  }
  /**
   * The computer moved to another network and has a Tailscale address: stop answering on the LAN (its old addresses,
   * the .local name) and keep phone access on over Tailscale. Pairing codes shown for a LAN address are void.
   */
  private dropLan() {
    for (const { kind, server } of this.listeners) {
      if (kind === "tailscale") continue;
      try { server.close(); server.closeAllConnections(); } catch { /* already gone with its address */ }
    }
    this.listeners = this.listeners.filter(l => l.kind === "tailscale");
    for (const address of this.addresses) if (address.kind !== "tailscale") this.hosts?.delete(new URL(`http://${authority(address.host, this.port ?? 80)}`).hostname);
    this.addresses = this.addresses.filter(a => a.kind === "tailscale");
    this.codes.clear();
    this.notice = "网络变了：局域网地址已停用，手机访问只保留 Tailscale";
    this.changed();
  }
  private disable(notice?: string) {
    this.stop();
    this.notice = notice;
    try { this.persist(false, this.port, this.idleHours); }
    catch { this.notice = (notice ?? "手机访问已关闭") + "。未能保存开关状态，请检查磁盘权限。"; }
    this.changed();
  }
  async enable(enabled: boolean) {
    if (!enabled) { this.disable(); return; }
    if (this.monitor) return;
    this.stop();
    const generation = this.generation;
    this.notice = undefined;
    try {
      const ips = this.network.ips();
      if (!ips.length) throw new Error("没有可监听的局域网或 Tailscale 地址");
      const addresses = await this.network.advertise(ips);
      if (generation !== this.generation) return;
      const monitor = new AutoClose(this.network.ips, ips, Date.now, () => this.idleHours);
      const gateway = this.gateway = new Gateway(this.host, this.devices, this.changed);
      for (let attempt = 0; attempt < 32; attempt++) {
        const port = !attempt && this.port ? this.port : randomInt(20000, 60001);
        // 整组监听成功、设置写入之后才接受请求。
        const hosts = new Set<string>();
        const group = this.http = createMobileServer({ root: this.root, hosts, gateway, pairing: this.codes, devices: this.devices, changed: this.changed });
        const listeners: typeof this.listeners = [];
        try {
          for (const ip of ips) {
            const server = group.listener();
            listeners.push({ kind: ip.kind, host: ip.host, server });
            await new Promise<void>((resolve, reject) => {
              server.once("error", reject);
              server.listen(port, ip.host, () => {
                server.off("error", reject);
                server.on("error", () => {
                  if (this.http === group) this.disable("网关监听中断，手机访问已关闭");
                });
                resolve();
              });
            });
            if (generation !== this.generation) { server.close(); return; }
          }
        } catch (err) {
          if (generation !== this.generation) return;
          group.close();
          this.http = undefined;
          if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") continue;
          throw err;
        }
        if (monitor.reason()) throw new Error("网络变了，手机访问已关闭");
        this.persist(true, port, this.idleHours);
        for (const a of addresses) hosts.add(new URL(`http://${authority(a.host, port)}`).hostname);
        this.port = port;
        this.addresses = addresses;
        this.listeners = listeners;
        this.hosts = hosts;
        this.monitor = monitor;
        this.timer = setInterval(() => this.check(monitor), 10_000);
        this.changed();
        return;
      }
      throw new Error("没有可用的监听端口");
    } catch (e) {
      if (generation === this.generation) this.disable(e instanceof Error && /^[\u3400-\u9fff]/.test(e.message) ? e.message : "无法启动手机访问，请检查网络和监听权限");
    }
  }
  /** Every ten seconds while phone access is on (and from tests): turn it off, or narrow it to Tailscale, when due. */
  check(monitor = this.monitor) {
    if (!monitor || monitor !== this.monitor) return;
    let reason;
    try {
      reason = monitor.reason();
      if (!reason && monitor.lanChanged()) this.dropLan();
    } catch { reason = "无法读取网络地址，手机访问已关闭"; }
    if (reason) this.disable(reason);
  }
  async pairing(host = this.addresses[0]?.host) {
    if (!this.monitor || !this.port || !this.addresses.some(a => a.host === host)) throw new Error("手机访问已关闭或地址无效");
    const { code, expiresAt } = this.codes.issue();
    const url = `http://${authority(host, this.port)}/#pair=${code}`;
    return { url, qrDataUrl: await QRCode.toDataURL(url, { width: 240 }), expiresAt };
  }
  revoke(id: string) {
    if (this.gateway) this.gateway.revoke(id);
    else { this.devices.revoke(id); this.changed(); }
  }
}
